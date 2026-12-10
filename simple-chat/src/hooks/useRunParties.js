import { useCallback, useEffect, useRef, useState } from 'react';
import { getRunParties } from '../lib/apiClient';

const DEFAULT_FILTERS = {
  search: '',
  role: '',
  significantOnly: false,
};

const DEFAULT_LIMIT = 30;

export function useRunParties(runId, { limit = DEFAULT_LIMIT, enabled = true } = {}) {
  const [parties, setParties] = useState([]);
  const [total, setTotal] = useState(0);
  const [roleCounts, setRoleCounts] = useState([]);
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
      setParties([]);
      setTotal(0);
      setRoleCounts([]);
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
    if (filters.search && String(filters.search).trim()) {
      params.search = String(filters.search).trim();
    }
    if (filters.role) params.role = filters.role;
    if (filters.significantOnly) params.significantOnly = true;

    Promise.resolve(getRunParties(runId, params, { signal: controller.signal }))
      .then((data) => {
        if (controller.signal.aborted) return;
        setParties(Array.isArray(data?.parties) ? data.parties : []);
        setTotal(Number.isFinite(Number(data?.total)) ? Number(data.total) : 0);
        setRoleCounts(Array.isArray(data?.roleCounts) ? data.roleCounts : []);
        setLoading(false);
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        setParties([]);
        setTotal(0);
        setRoleCounts([]);
        setLoading(false);
        setError(err?.message || 'Učitavanje imenika stranaka nije uspjelo.');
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
  const hasNext = offset + parties.length < total;
  const nextPage = useCallback(() => {
    setOffset((prev) => (prev + parties.length < total ? prev + limit : prev));
  }, [parties.length, total, limit]);
  const prevPage = useCallback(() => {
    setOffset((prev) => Math.max(0, prev - limit));
  }, [limit]);

  return {
    parties,
    total,
    roleCounts,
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

export default useRunParties;
