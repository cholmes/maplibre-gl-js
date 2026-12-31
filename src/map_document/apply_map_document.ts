import {getJSON} from '../util/ajax.ts';
import {buildMapDocumentStyle} from './build_style.ts';
import {isMapDocument} from './map_document.ts';

import type {Map as MapLibreMap} from '../ui/map.ts';
import type {
    BuiltMapDocument,
    MapDocumentSpecification,
    MapDocumentWarning
} from './map_document.ts';

/** Options for {@link applyMapDocument}. */
export type ApplyMapDocumentOptions = {
    /**
     * The URL a document passed as an object was retrieved from, against which its relative
     * references resolve. When a URL is passed instead of a document, that URL is the base.
     */
    baseUrl?: string;
    /** Whether to apply the document's opening `view` to the map. */
    applyView?: boolean;
    /** Whether to apply the document's `extent` as navigation limits. */
    applyExtent?: boolean;
};

/** What a map document turned into, and what the client needs to build its UI around it. */
export type MapDocumentResult = BuiltMapDocument & {
    /** The document as it was applied, which a client that was handed a URL does not otherwise hold. */
    document: MapDocumentSpecification;
};

/** The world, which is where a map with neither a view nor any stated extent opens. */
const WORLD: Bounds = [-180, -85.051129, 180, 85.051129];

/** Bounds as the map takes them: `[west, south, east, north]`. */
type Bounds = [number, number, number, number];

/** The bounds a document opens to when it states no `view`: its extent, else what its layers cover. */
export function defaultBounds(doc: MapDocumentSpecification): Bounds {
    if (doc.extent?.bbox) return bboxToBounds(doc.extent.bbox);

    const boxes = [doc.basemap, ...(doc.layers ?? [])]
        .filter(layer => layer?.bbox)
        .map(layer => bboxToBounds(layer.bbox));
    if (!boxes.length) return WORLD;

    return [
        Math.min(...boxes.map(box => box[0])),
        Math.min(...boxes.map(box => box[1])),
        Math.max(...boxes.map(box => box[2])),
        Math.max(...boxes.map(box => box[3]))
    ];
}

/** A 4- or 6-number STAC-style bbox as bounds, dropping the elevations of the 6-number form. */
function bboxToBounds(bbox: number[]): Bounds {
    return bbox.length === 6 ?
        [bbox[0], bbox[1], bbox[3], bbox[4]] :
        [bbox[0], bbox[1], bbox[2], bbox[3]];
}

/** Moves the map to the document's opening camera, or frames what the document says it covers. */
function applyView(map: MapLibreMap, doc: MapDocumentSpecification): void {
    if (!doc.view) {
        map.fitBounds(defaultBounds(doc), {animate: false});
        return;
    }

    // The specification: a view's `bbox` wins over its `center` and `zoom` when both are given.
    if (doc.view.bbox) {
        map.fitBounds(bboxToBounds(doc.view.bbox), {animate: false});
        if (doc.view.bearing !== undefined || doc.view.pitch !== undefined) {
            map.jumpTo({bearing: doc.view.bearing ?? 0, pitch: doc.view.pitch ?? 0});
        }
        return;
    }

    map.jumpTo({
        center: doc.view.center,
        zoom: doc.view.zoom,
        bearing: doc.view.bearing ?? 0,
        pitch: doc.view.pitch ?? 0
    });
}

/**
 * Applies the document's `extent` as navigation limits. Both of its zoom bounds are inclusive, which
 * is what the map's own `minZoom` and `maxZoom` mean, so they transfer unchanged.
 */
function applyExtent(map: MapLibreMap, doc: MapDocumentSpecification): void {
    const extent = doc.extent;
    if (!extent) return;

    if (extent.bbox) map.setMaxBounds(bboxToBounds(extent.bbox));
    if (extent.minzoom !== undefined) map.setMinZoom(extent.minzoom);
    if (extent.maxzoom !== undefined) map.setMaxZoom(extent.maxzoom);
}

/** A projection other than Web Mercator, which this renderer presents on the sphere it knows. */
function checkProjection(doc: MapDocumentSpecification, warnings: MapDocumentWarning[]): void {
    const projection = doc.projection;
    if (!projection || projection === 'EPSG:3857' || projection === 'EPSG:900913') return;

    warnings.push({message: `\`projection\` is \`${projection}\`; this renderer draws the document in Web Mercator. Use \`maplibre:projection\` to ask for a globe.`});
}

/**
 * Shows a [Cloud-Native Map](https://github.com/cholmes/cng-map-spec) document on a map: its
 * basemap, its overlays interleaved at the basemap's label boundary, its opening view and its
 * navigation limits.
 *
 * A layer whose source this renderer cannot read is skipped and reported in `warnings` rather than
 * failing the document, which is what the specification asks of a client. The returned layer states
 * are what a layer switcher, a legend and a popup handler each need to address a document layer:
 * nothing of the document's UI is built here.
 *
 * @param map - The map to show the document on. Its style is replaced.
 * @param document - The document, or the URL of one.
 * @param options - See {@link ApplyMapDocumentOptions}.
 * @example
 * ```ts
 * const map = new Map({container: 'map'});
 * const {layers, warnings} = await applyMapDocument(map, 'https://maps.example.com/coffee.map.json');
 * for (const warning of warnings) console.warn(warning.message);
 * ```
 */
export async function applyMapDocument(
    map: MapLibreMap,
    document: MapDocumentSpecification | string,
    options: ApplyMapDocumentOptions = {}
): Promise<MapDocumentResult> {
    let doc: MapDocumentSpecification;
    let baseUrl = options.baseUrl;

    if (typeof document === 'string') {
        baseUrl = document;
        const response = await getJSON<MapDocumentSpecification>({url: document}, new AbortController());
        doc = response.data;
    } else {
        doc = document;
    }

    if (!isMapDocument(doc)) {
        throw new Error('Not a map document: `type` must be "Map" and `map_version` must be a string.');
    }

    const built = await buildMapDocumentStyle(doc, {baseUrl});
    checkProjection(doc, built.warnings);

    map.setStyle(built.style);
    if (options.applyView !== false) applyView(map, doc);
    if (options.applyExtent !== false) applyExtent(map, doc);

    return {...built, document: doc};
}
