import { useCallback, useEffect, useRef, useState } from 'react';
import { getRunCatalogDocuments } from '../lib/apiClient';

const DEFAULT_FILTERS = {
  docLane: '',
  isActiveHead: undefined,
  search: '',
};

const DEFAULT_LIMIT = 25;

export function useRunCatalog(runId, { limit = DEFAULT_LIMIT, enabled = true } = {}) {
  const [documents, setDocuments] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [offset, setOffset] = useState(0);

  const abortRef = useRef(null);

  useEffect(() => {
    setFilters(DEFAULT_FILTERS);
    setOffset(0);
  }, [runId]);

  useEffect(() => {
    if (!enabled || !runId) {
      setDocuments([]);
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
    if (filters.docLane) params.docLane = filters.docLane;
    if (filters.isActiveHead !== undefined && filters.isActiveHead !== null && filters.isActiveHead !== '') {
      params.isActiveHead = filters.isActiveHead;
    }
    if (filters.search && String(filters.search).trim()) {
      params.search = String(filters.search).trim();
    }

    Promise.resolve(getRunCatalogDocuments(runId, params, { signal: controller.signal }))
      .then((data) => {
        if (controller.signal.aborted) return;
        setDocuments(Array.isArray(data?.documents) ? data.documents : []);
        setTotal(Number.isFinite(Number(data?.total)) ? Number(data.total) : 0);
        setLoading(false);
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        setDocuments([]);
        setTotal(0);
        setLoading(false);
        setError(err?.message || 'Učitavanje kataloga dokumenata nije uspjelo.');
      });

    return () => controller.abort();
  }, [runId, enabled, limit, offset, filters]);

  const setFilter = useCallback((keyOrPatch, value) => {
    setOffset(0);
    setFilters((prev) => {
      if (typeof keyOrPatch === 'string') return { ...prev, [keyOrPatch]: value };
      if (keyOrPatch && typeof keyOrPatch === 'object') return { ...prev, ...keyOrPatch };
      return prev;
    });
  }, []);

  const resetFilters = useCallback(() => {
    setOffset(0);
    setFilters(DEFAULT_FILTERS);
  }, []);

  const hasPrev = offset > 0;
  const hasNext = offset + documents.length < total;
  const nextPage = useCallback(() => {
    setOffset((prev) => (prev + documents.length < total ? prev + limit : prev));
  }, [documents.length, total, limit]);
  const prevPage = useCallback(() => {
    setOffset((prev) => Math.max(0, prev - limit));
  }, [limit]);

  return {
    documents,
    total,
    loading,
    error,
    filters,
    setFilter,
    resetFilters,
    offset,
    limit,
    hasNext,
    hasPrev,
    nextPage,
    prevPage,
  };
}

export default useRunCatalog;
