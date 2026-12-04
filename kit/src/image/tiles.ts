/** A map's picture tiles through the host (./protocol): a Leaflet tile layer
 *  whose tiles the host loads, so a tile server that asks for a `Referer`
 *  (OpenStreetMap's) serves them. No Leaflet import: the app hands its own
 *  `TileLayer` class in, so an app with no map pays nothing for this.
 *
 *    import L from "leaflet";
 *    const Tiles = hostTileLayer(L.TileLayer, images);   // images: useImages()
 *    new Tiles("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(map);
 *
 *  A tile the host does not load for this page (an older host, a URL outside
 *  the app's declared hosts) is asked for by the page itself, as Leaflet does. */
import type { ImageClient } from "./client.js";

/** What of a Leaflet `TileLayer` is used. */
export interface TileLayerLike {
  getTileUrl(coords: unknown): string;
  createTile(coords: unknown, done: (error: unknown, tile: HTMLElement) => void): HTMLElement;
  options?: { errorTileUrl?: string };
}

/** What makes a tile's element and a picture's URL: the page's own by default. */
export interface TileDom {
  createImage(): HTMLImageElement;
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

const pageDom = (): TileDom => ({
  createImage: () => document.createElement("img"),
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
});

/** `TileLayer`, with its tiles loaded by the host where the host loads them. */
export function hostTileLayer<C extends new (...args: any[]) => TileLayerLike>(TileLayer: C, images: ImageClient, dom: TileDom = pageDom()): C {
  return class HostTileLayer extends TileLayer {
    override createTile(coords: unknown, done: (error: unknown, tile: HTMLElement) => void): HTMLElement {
      const url = this.getTileUrl(coords);
      if (!images.covers(url)) return super.createTile(coords, done);
      const tile = dom.createImage();
      tile.alt = "";
      let made: string | null = null;
      const free = () => {
        if (made) dom.revokeObjectURL(made);
        made = null;
      };
      tile.addEventListener("load", () => {
        // The picture is drawn: its URL is no longer needed.
        free();
        done(null, tile);
      });
      tile.addEventListener("error", (e) => {
        free();
        const spare = this.options?.errorTileUrl;
        if (spare && tile.getAttribute("src") !== spare) tile.src = spare;
        done(e, tile);
      });
      void images.load(url).then((got) => {
        // The page's own request where the host gave none: no worse than before.
        tile.src = got.ok ? (made = dom.createObjectURL(got.blob)) : url;
      });
      return tile;
    }
  };
}
