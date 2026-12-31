import type {LayerSpecification, StyleSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {MapLibreMapDocumentExtension, MapLibreMapDocumentLayerExtension} from './maplibre_extension.ts';

/** The version of the Cloud-Native Map specification these types describe. */
export const MAP_DOCUMENT_VERSION = '0.1.0';

/**
 * The opening camera of a map document. Zoom levels are WebMercatorQuad levels whatever the
 * display projection is.
 */
export type MapDocumentView = {
    /** `[longitude, latitude]` in WGS 84. */
    center?: [number, number];
    zoom?: number;
    bearing?: number;
    pitch?: number;
    /** An extent to open framed, in the 4- or 6-number form; it wins over `center` and `zoom`. */
    bbox?: number[];
};

/**
 * Limits on where a reader may navigate, as distinct from where the map opens.
 *
 * Both zoom bounds are inclusive here, matching the `minZoom`/`maxZoom` map options rather than the
 * exclusive `maxzoom` of a style layer.
 */
export type MapDocumentExtent = {
    /** Maximum bounds in WGS 84, `[west, south, east, north]` or the 6-number form with elevations. */
    bbox?: number[];
    /** `[min, max]`, the zooms the reader can reach, both inclusive. */
    zoom_range?: [number, number];
    /** @deprecated The 0.1.0 spelling of `zoom_range`, read as a legacy alias; publishers must not write it. */
    minzoom?: number;
    /** @deprecated The 0.1.0 spelling of `zoom_range`, read as a legacy alias; publishers must not write it. */
    maxzoom?: number;
};

/**
 * Which input gestures move the camera. Every field defaults to `true`, so a document says only what
 * it takes away — scroll capture being the one an embedder needs taken away.
 */
export type MapDocumentInteraction = {
    scroll_zoom?: boolean;
    drag_pan?: boolean;
    drag_rotate?: boolean;
    touch_zoom?: boolean;
    touch_rotate?: boolean;
    keyboard?: boolean;
};

/** Which source types a map document may name. The set is closed per specification version. */
export type MapDocumentSourceType =
    | 'pmtiles'
    | 'tilejson'
    | 'xyz'
    | 'ogc-tiles'
    | 'cog'
    | 'geojson'
    | 'geoparquet'
    | 'flatgeobuf'
    | 'wms'
    | 'wmts'
    | 'maplibre-style'
    | 'local';

/**
 * Where a layer's data or imagery comes from: a tagged union on `type` whose members carry the few
 * fields that cannot be discovered from the resource itself.
 */
export type MapDocumentSource = {
    type: MapDocumentSourceType;
    /** Absolute URL, or relative to the map document. Required except for `geojson` with inline `data`. */
    href?: string;
    /** Whether a tiled source delivers data or rendered imagery. Recommended wherever it applies. */
    data_type?: 'vector' | 'raster';
    /** For `pmtiles`: restricts which of the archive's source-layers are used. */
    source_layers?: string[];
    /** For `xyz`: `mvt` makes the source a vector source, the image formats make it a raster one. */
    format?: 'png' | 'jpeg' | 'webp' | 'mvt';
    /** For `xyz`: the lowest zoom tiles exist for, inclusive. */
    min_tile_zoom?: number;
    /** For `xyz`: the highest zoom tiles exist for, inclusive; clients overzoom above it. */
    max_tile_zoom?: number;
    /** For `xyz`: `[west, south, east, north]` in WGS 84. */
    bounds?: number[];
    /** For `xyz`: `tms` flips the y coordinate. */
    scheme?: 'xyz' | 'tms';
    /** For `xyz`: hostnames substituted for `{s}` in `href`. */
    servers?: string[];
    /** For `geojson`: the document itself, as an alternative to `href`. */
    data?: unknown;
    /** For `wms`: the service's own layer names. */
    layers?: string[];
    /** For `wmts`: the service's own layer name. */
    layer?: string;
    /** For `ogc-tiles` and `wmts`. */
    tile_matrix_set?: string;
    /** For `local`: the file the reader has to supply, which is all a published document can say about it. */
    name?: string;
    /**
     * Why this delivery exists. The containing source is `primary` by definition and need not say
     * so; the purposes that take less of the data, or a picture of it, are the ones a client is
     * asked not to prefer over a delivery it reads natively.
     */
    purpose?: 'primary' | 'faster' | 'fallback' | 'lower-fidelity' | 'rendered';
    /**
     * Other deliveries of the same data, in the author's order of preference after this source. Each
     * entry is a source object in its own right, carries no `alternates` of its own, and delivers
     * the same content — so the layer's `style` applies to whichever one a client renders.
     */
    alternates?: MapDocumentSource[];
    [renderParameter: string]: unknown;
};

/** Drawing rules for a data source: a referenced MapLibre style, inline style layers, or both. */
export type MapDocumentStyle = {
    /** URL of a MapLibre style document, of which only `layers`, `sprite`, `glyphs` and `font-faces` apply. */
    href?: string;
    /** Inline style layers, which patch the referenced style when `href` is also given. */
    layers?: LayerSpecification[];
};

/** The catalog record a layer's source was taken from, used for attribution and lineage, never to render. */
export type MapDocumentProvenance = {
    href: string;
    type?: string;
    asset?: string;
};

/** What to show when a reader interacts with a feature of a layer. */
export type MapDocumentPopup = {
    /** Property names to show, in order. */
    attributes: string[];
    trigger?: 'click' | 'hover';
};

/** A legend symbol, a tagged union on `type` mirroring the shapes a style can draw. */
export type MapDocumentLegendSymbol = {
    type: 'fill' | 'line' | 'circle' | 'gradient' | 'image';
    color?: string;
    outline?: string;
    width?: number;
    dash?: number[];
    radius?: number;
    stops?: Array<{color: string; value?: number | string}>;
    href?: string;
};

/** Legend content as the publisher authored it, which takes precedence over anything derived from styles. */
export type MapDocumentLegend = {
    title?: string;
    entries: Array<{label: string; symbol: MapDocumentLegendSymbol}>;
};

/** A layer switcher grouping, which may also make its members mutually exclusive. */
export type MapDocumentGroup = {
    id: string;
    title?: string;
    visibility_mode?: 'independent' | 'exclusive';
};

/** A typed relation of a map document, shaped like a STAC link. */
export type MapDocumentLink = {
    href: string;
    rel: string;
    type?: string;
    title?: string;
};

/**
 * One layer of a map document: exactly one source, with optional drawing rules and presentation.
 *
 * The basemap is the same object, except that `slot`, `group`, `popup` and the zoom bounds do not
 * apply to it.
 */
export type MapDocumentLayer = MapLibreMapDocumentLayerExtension & {
    /** Unique among all layers of the document, the basemap included. */
    id: string;
    title?: string;
    description?: string;
    attribution?: string;
    /** The layer's extent in WGS 84, which feeds the default view without any source being fetched. */
    bbox?: number[];
    source: MapDocumentSource;
    provenance?: MapDocumentProvenance;
    /** Only for sources that deliver data; a source that delivers rendered imagery carries its portrayal itself. */
    style?: MapDocumentStyle;
    /** Multiplies every `*-opacity` paint property of the style layers this layer expands to. */
    opacity?: number;
    /** Whether the layer is shown when the map loads. */
    visible?: boolean;
    /** The layer is hidden below this zoom, inclusive. */
    minzoom?: number;
    /** The layer is hidden from this zoom up, exclusive, as for a style layer. */
    maxzoom?: number;
    /** Where the layer sits relative to the basemap's labels. */
    slot?: 'below-labels' | 'above-labels';
    /** `id` of a group; a value matching no group leaves the layer ungrouped. */
    group?: string;
    popup?: MapDocumentPopup;
    /** The same shape as `popup`, shown on hover; a client without hover ignores it. */
    tooltip?: MapDocumentPopup;
    /** Whether the client should indicate the feature under the cursor. Default `false`. */
    highlight?: boolean;
    legend?: MapDocumentLegend;
};

/**
 * A Cloud-Native Map document: an ordered set of layers over a basemap, with an opening view,
 * metadata and provenance, resolvable from the document alone.
 *
 * @see [Cloud-Native Map specification](https://github.com/cholmes/cng-map-spec)
 */
export type MapDocumentSpecification = MapLibreMapDocumentExtension & {
    /** The specification version the document conforms to, e.g. `"0.1.0"`. */
    map_version: string;
    type: 'Map';
    id?: string;
    title: string;
    description?: string;
    attribution?: string;
    license?: string;
    created?: string;
    updated?: string;
    keywords?: string[];
    view?: MapDocumentView;
    extent?: MapDocumentExtent;
    /** Which input gestures move the camera; every field defaults to `true`. */
    interaction?: MapDocumentInteraction;
    /** The projection as an authority code; zoom levels stay WebMercatorQuad whatever it is. */
    projection?: string;
    basemap?: MapDocumentLayer;
    /** Overlay layers, bottom to top. */
    layers?: MapDocumentLayer[];
    groups?: MapDocumentGroup[];
    legend?: MapDocumentLegend;
    links?: MapDocumentLink[];
    /** JSON Schema URIs of the extensions the document uses. */
    extensions?: string[];
};

/**
 * Something a document asked for that could not be done, reported rather than thrown: a map whose
 * every layer a client understands is rare, and a document is still worth showing without one.
 */
export type MapDocumentWarning = {
    /** The `id` of the layer the warning is about, absent for document-level warnings. */
    layerId?: string;
    message: string;
};

/**
 * How a layer, or the document itself, came out. The vocabulary is closed, so that one broken map
 * opened in two clients is described the same way.
 */
export type MapDocumentStatusTerm =
    | 'loading'
    | 'loaded'
    | 'approximated'
    | 'hidden'
    | 'hidden-by-group'
    | 'skipped'
    | 'failed';

/** A status with the reason the terms that carry one require, reported about the document as a whole. */
export type MapDocumentStatus = {
    status: MapDocumentStatusTerm;
    reason?: string;
};

/**
 * What one document layer became in the built style, which is what a layer switcher, a legend and a
 * popup handler each need to address it.
 */
export type MapDocumentLayerState = {
    id: string;
    title: string;
    /** How the layer came out. A `skipped` layer has no style layers and is in this list to be reported. */
    status: MapDocumentStatusTerm;
    /** Why, for the statuses that carry a reason: `approximated`, `hidden-by-group`, `skipped`, `failed`. */
    reason?: string;
    /** The style layer ids this layer expanded to, in render order, already namespaced. */
    styleLayerIds: string[];
    /** The style source id the layer's data was given. */
    sourceId?: string;
    visible: boolean;
    group?: string;
    attribution?: string;
    popup?: MapDocumentPopup;
    /** Shown on hover; wiring it is the embedding application's job, as for `popup`. */
    tooltip?: MapDocumentPopup;
    /** Whether the layer asks for the feature under the cursor to be indicated, which the embedder wires. */
    highlight?: boolean;
    legend?: MapDocumentLegend;
};

/** A map document resolved into one style, with everything a client needs to build its UI around it. */
export type BuiltMapDocument = {
    style: StyleSpecification;
    /**
     * The map's own `attribution`, which a client has to show itself: MapLibre collects attribution
     * from sources, and a map document's attribution belongs to no source.
     */
    attribution?: string;
    /**
     * One entry per document layer, bottom to top, the basemap excluded. A layer that was skipped is
     * here too, carrying `status: 'skipped'` and no style layers: a reader asking why a layer is
     * missing needs it named.
     */
    layers: MapDocumentLayerState[];
    /**
     * Statuses about the document rather than about any one layer — an ignored `projection`, an
     * unenforced `extent` — where `approximated` with a reason is the common case.
     */
    statuses: MapDocumentStatus[];
    /** Layers that were skipped and other things the client should tell the user about. */
    warnings: MapDocumentWarning[];
};

/**
 * Whether a value is a map document, tested the way a client that is handed JSON of unknown shape
 * has to test it.
 */
export function isMapDocument(value: unknown): value is MapDocumentSpecification {
    return !!value && typeof value === 'object' && (value as MapDocumentSpecification).type === 'Map' &&
        typeof (value as MapDocumentSpecification).map_version === 'string';
}
