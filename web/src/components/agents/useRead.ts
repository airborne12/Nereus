import { useEffect, useState } from 'react';

type Loader<T> = (signal: AbortSignal) => Promise<T>;

/** Only expose the answer for the current request. Callers memoize the reader on its query inputs. */
export function useRead<T>(read: Loader<T> | null): { data?: T; error?: string } {
  const [answer, setAnswer] = useState<{ read: Loader<T>; data?: T; error?: string } | null>(null);
  useEffect(() => {
    if (!read) return;
    const ac = new AbortController();
    read(ac.signal).then(
      (data) => { if (!ac.signal.aborted) setAnswer({ read, data }); },
      (e: Error) => { if (!ac.signal.aborted) setAnswer({ read, error: e.message }); },
    );
    return () => ac.abort();
  }, [read]);
  return answer?.read === read ? answer : {};
}
