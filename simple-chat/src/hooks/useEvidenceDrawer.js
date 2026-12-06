import { useCallback, useEffect, useRef, useState } from 'react';
import { getRunChunk, searchRunChunks } from '../lib/apiClient';

export function useEvidenceDrawer(runId) {
  const [isOpen, setIsOpen] = useState(false);
  const [activeContext, setActiveContext] = useState(null);
  const [chunk, setChunk] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const cacheRef = useRef(new Map());
  const abortRef = useRef(null);

  const abortInFlight = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  useEffect(() => {
    cacheRef.current.clear();
    return () => {
      abortInFlight();
    };
  }, [runId, abortInFlight]);

  const closeEvidence = useCallback(() => {
    abortInFlight();
    setIsOpen(false);
  }, [abortInFlight]);

  const openEvidence = useCallback(async (context = {}) => {
    abortInFlight();
    setIsOpen(true);
    setActiveContext(context);

    const chunkId = context?.chunkId || context?.sourceChunkId;
    const docId = context?.docId;
    if (!runId || (!chunkId && !docId)) {
      setChunk(null);
      setLoading(false);
      setError('Identifikator isječka (chunkId) nije dostupan za ovu stavku.');
      return;
    }

    const docCacheKey = docId ? `${runId}:doc:${docId}` : null;
    if (chunkId) {
      const cacheKey = `${runId}:${chunkId}`;
      if (cacheRef.current.has(cacheKey)) {
        setChunk(cacheRef.current.get(cacheKey));
        setLoading(false);
        setError('');
        return;
      }
    } else if (docCacheKey && cacheRef.current.has(docCacheKey)) {
      setChunk(cacheRef.current.get(docCacheKey));
      setLoading(false);
      setError('');
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setChunk(null);
    setLoading(true);
    setError('');

    try {
      let resolvedChunkId = chunkId;
      if (!resolvedChunkId && docId) {
        const list = await searchRunChunks(runId, { docId, limit: 1, signal: controller.signal });
        if (controller.signal.aborted) return;
        resolvedChunkId = list?.chunks?.[0]?.chunkId;
        if (!resolvedChunkId) {
          setChunk(null);
          setLoading(false);
          setError('Izvorni isječak dokumenta nije pronađen.');
          return;
        }
      }

      const cacheKey = `${runId}:${resolvedChunkId}`;
      if (cacheRef.current.has(cacheKey)) {
        const cached = cacheRef.current.get(cacheKey);
        if (docCacheKey) cacheRef.current.set(docCacheKey, cached);
        setChunk(cached);
        setLoading(false);
        return;
      }

      const data = await getRunChunk(runId, resolvedChunkId, { signal: controller.signal });
      if (controller.signal.aborted) return;
      cacheRef.current.set(cacheKey, data);
      if (docCacheKey) {
        cacheRef.current.set(docCacheKey, data);
      }
      setChunk(data);
      setLoading(false);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      setChunk(null);
      setLoading(false);
      setError(
        err?.status === 404
          ? 'Izvorni isječak dokumenta nije pronađen.'
          : err?.message || 'Učitavanje izvornog isječka nije uspjelo.',
      );
    }
  }, [runId, abortInFlight]);

  return {
    isOpen,
    activeContext,
    chunk,
    loading,
    error,
    openEvidence,
    closeEvidence,
  };
}

export default useEvidenceDrawer;
