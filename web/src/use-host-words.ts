import { useEffect, useMemo, useState } from "preact/hooks";
import { formats, wordsFor, type Formats } from "@strut/kit/folds";
import { getHostLocale, HOST_WORDS, subscribeHostLocale, type HostWords } from "./words";

/** Reactive host locale (updates when `strut/locale/set` changes it). */
export function useHostLocale(): string {
  const [locale, setLocale] = useState(getHostLocale);
  useEffect(() => {
    setLocale(getHostLocale());
    return subscribeHostLocale(() => setLocale(getHostLocale()));
  }, []);
  return locale;
}

/** Reactive host words for sheets and overlays. */
export function useHostWords(): HostWords {
  const locale = useHostLocale();
  return useMemo(() => wordsFor(HOST_WORDS, locale), [locale]);
}

/** Reactive host number/sats/time formatter. */
export function useHostFormats(): Formats {
  const locale = useHostLocale();
  return useMemo(() => formats(locale), [locale]);
}
