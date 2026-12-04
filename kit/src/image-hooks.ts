/** `useImages` and `useHostImage` (./image): a picture from another site,
 *  loaded by the HOST — an app's frame sends no Referer, and a server that
 *  asks for one (a map's tiles) refuses the frame's own request. */
import { useEffect, useState } from "react";
import { useStrutImages } from "./provider.js";
import type { LoadedImage } from "./image/client.js";

export interface UseImages {
  /** The host loads pictures for this page: the app declares their hosts
   *  under `csp.resourceDomains`. */
  available: boolean;
  /** The host loads THIS url (it is under a declared host). */
  covers(url: string): boolean;
  /** The picture at `url` as a Blob, or why not; never throws. For a map,
   *  hand this object to `hostTileLayer`. */
  load(url: string): Promise<LoadedImage>;
}

export function useImages(): UseImages {
  const images = useStrutImages();
  return { available: images.available(), covers: images.covers, load: images.load };
}

export interface UseHostImage {
  /** What to give `<img src>`: the host's copy once it is loaded, or the URL
   *  itself where the host loads none. Undefined while the host is loading. */
  src: string | undefined;
  pending: boolean;
}

/** One picture for an `<img>`: through the host where it loads this URL,
 *  else the URL as it is. */
export function useHostImage(url: string | undefined): UseHostImage {
  const images = useStrutImages();
  const viaHost = !!url && images.covers(url);
  const [made, setMade] = useState<{ url: string; src: string } | null>(null);
  useEffect(() => {
    if (!url || !viaHost) return;
    let gone = false;
    let blobUrl: string | null = null;
    void images.load(url).then((got) => {
      if (gone) return;
      blobUrl = got.ok ? URL.createObjectURL(got.blob) : null;
      setMade({ url, src: blobUrl ?? url });
    });
    return () => {
      gone = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [url, viaHost, images]);
  if (!url) return { src: undefined, pending: false };
  if (!viaHost) return { src: url, pending: false };
  return made?.url === url ? { src: made.src, pending: false } : { src: undefined, pending: true };
}
