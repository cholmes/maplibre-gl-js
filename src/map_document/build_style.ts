import {getProtocol} from '../source/protocol_crud.ts';
import {getJSON} from '../util/ajax.ts';
import {applyMapLibreExtension, applyPaintOverrides} from './maplibre_extension.ts';

import type {
    ExpressionSpecification,
    LayerSpecification,
    SourceSpecification,
    StyleSpecification
} from '@maplibre/maplibre-gl-style-spec';
import type {
    BuiltMapDocument,
    MapDocumentLayer,
    MapDocumentLayerState,
    MapDocumentSource,
    MapDocumentSpecification,
    MapDocumentStatus,
    MapDocumentWarning
} from './map_document.ts';

/**
 * The documents a map document points at, fetched. Keeping them out of the merge is what lets the
 * merge be a pure function of JSON, which is the part other MapLibre renderers can share.
 */
export type MapDocumentResources = {
    /** The basemap's style document, when the basemap's source is `maplibre-style`. */
    basemapStyle?: StyleSpecification;
    /** The stylesheet named by a layer's `style.href`, keyed by the layer's `id`. */
    layerStyles?: Record<string, Partial<StyleSpecification>>;
    /** The style document named by a layer whose *source* is `maplibre-style`, keyed by the layer's `id`. */
    layerSourceStyles?: Record<string, StyleSpecification>;
};

/** Options shared by resolving a document and merging it. */
export type MapDocumentOptions = {
    /**
     * The URL the document was retrieved from, against which its relative references resolve. A
     * document reached without one — a local file, a document packed into a link — must use
     * absolute references.
     */
    baseUrl?: string;
};

/**
 * The paint properties each style layer type multiplies a document layer's `opacity` into. A type
 * absent from this table has no opacity property, and `hillshade` is the one that renders.
 */
const OPACITY_PROPERTIES: Record<string, string[]> = {
    background: ['background-opacity'],
    circle: ['circle-opacity', 'circle-stroke-opacity'],
    'color-relief': ['color-relief-opacity'],
    fill: ['fill-opacity'],
    'fill-extrusion': ['fill-extrusion-opacity'],
    heatmap: ['heatmap-opacity'],
    line: ['line-opacity'],
    raster: ['raster-opacity'],
    symbol: ['icon-opacity', 'text-opacity']
};

/** The source types whose data a style's `layers` draw, as against the ones that deliver pixels. */
const DATA_SOURCE_TYPES = new Set(['pmtiles', 'tilejson', 'xyz', 'ogc-tiles', 'geojson', 'geoparquet', 'flatgeobuf']);

/**
 * Source types this renderer has no way to read, with what a reader should be told instead. A client
 * skips such a layer and carries on: a document is not invalid for naming a format its reader lacks.
 */
const UNSUPPORTED_SOURCE_TYPES: Record<string, string> = {
    geoparquet: 'GeoParquet is not readable by MapLibre GL JS; publish a PMTiles or GeoJSON delivery of the same data as well.',
    flatgeobuf: 'FlatGeobuf is not readable by MapLibre GL JS; publish a PMTiles or GeoJSON delivery of the same data as well.',
    wms: 'WMS is not a MapLibre source type; an `xyz` or `tilejson` delivery of the same imagery would render.',
    wmts: 'WMTS is not a MapLibre source type; an `xyz` or `tilejson` delivery of the same imagery would render.',
    'ogc-tiles': 'OGC API \u2014 Tiles needs the tileset document read and its templated `item` link substituted, which this renderer does not do; a tile path guessed from `href` is not a conforming substitute.'
};

/**
 * The tile matrix sets whose ids are the zoom level and whose rows run north to south, so that
 * rewriting `{tileMatrix}/{tileRow}/{tileCol}` to `{z}/{y}/{x}` and handing the result to an XYZ
 * reader puts the tiles where they belong. Any other set needs a real tile-matrix-set
 * implementation, and the specification lets a client without one skip the layer naming the set.
 */
const WEB_MERCATOR_QUAD_LIKE = new Set(['WebMercatorQuad', 'GoogleMapsCompatible']);

/**
 * The authority codes this renderer draws without reprojecting anything. `102100` is Esri's code for
 * Web Mercator and the specification requires it to be read as `EPSG:3857`; `900913` is OSGeo's.
 */
const RENDERABLE_CRS = new Set(['EPSG:3857', 'EPSG:900913', 'EPSG:102100', 'EPSG:4326']);

/** The `cog` render parameters a client that renders COGs at all must honour, and this one cannot. */
const COG_RENDER_PARAMETERS = ['bidx', 'rescale', 'nodata', 'resampling'] as const;

/**
 * What a protocol-backed source type needs registered, with what a reader should be told when it is
 * not. A protocol is registered at run time, so readability here is a fact about the client rather
 * than about the format.
 */
const PROTOCOL_SOURCE_TYPES: Record<string, {protocol: string; message: string}> = {
    pmtiles: {
        protocol: 'pmtiles://',
        message: 'no `pmtiles` protocol is registered. Call `addProtocol(\'pmtiles\', new pmtiles.Protocol().tile)` before applying the document.'
    },
    cog: {
        protocol: 'cog://',
        message: 'no `cog` protocol is registered. Register one (for example `@geomatico/maplibre-cog-protocol`) to render Cloud-Optimized GeoTIFFs.'
    }
};

/**
 * How far down the list of deliveries a `purpose` pushes an alternate.
 *
 * The specification orders `alternates` by author preference and offers `size` as the only ground
 * for reordering, but it also says choice SHOULD weigh `purpose`: a client SHOULD NOT prefer a
 * `lower-fidelity` or a `rendered` entry over one it reads natively, because those two change what
 * the reader sees. It is silent on whether a `faster` entry may be taken ahead of a plain one, so
 * that case takes the author at their word — `faster` promises the same content — while `fallback`
 * sorts after the plain entries, which is what its own definition says it is for.
 */
const DELIVERY_PURPOSE_RANK: Record<string, number> = {
    faster: 0,
    primary: 1,
    fallback: 2,
    'lower-fidelity': 3,
    rendered: 3
};

/** The fields of a basemap style document that a map document overrides, so that it ignores them. */
const BASEMAP_IGNORED_KEYS = ['center', 'zoom', 'bearing', 'pitch', 'roll', 'elevation', 'terrain', 'sky', 'light', 'projection'] as const;

/**
 * Resolves a reference against the document's base, which is its `self` link if it has one and
 * otherwise the URL it was retrieved from.
 */
export function resolveReference(href: string, baseUrl?: string): string {
    if (!baseUrl) return href;
    try {
        return new URL(href, baseUrl).href;
    } catch {
        return href;
    }
}

/**
 * Resolves an `xyz` tile template against the document's base.
 *
 * A template is not a URL: `{z}`, `{x}`, `{y}` and `{s}` are placeholders, and URL resolution
 * percent-encodes the braces of the first three and rejects the fourth outright, because it sits in
 * the host. An absolute template is therefore left alone, and a relative one has its braces restored.
 */
export function resolveTemplate(template: string, baseUrl?: string): string {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(template)) return template;
    return resolveReference(template, baseUrl).replace(/%7B/gi, '{').replace(/%7D/gi, '}');
}

/** The base a document's relative references resolve against: its `self` link, else where it came from. */
function documentBase(doc: MapDocumentSpecification, options: MapDocumentOptions): string | undefined {
    const self = doc.links?.find(link => link.rel === 'self');
    return self?.href ?? options.baseUrl;
}

/**
 * An authority code in its `AUTHORITY:CODE` form, so that a bare `102100` out of ArcGIS Web Map JSON
 * reads as the EPSG code it is.
 */
export function normalizeCrs(crs: string): string {
    const code = crs.trim();
    return /^\d+$/.test(code) ? `EPSG:${code}` : code.toUpperCase();
}

/** Whether this renderer can draw content in a CRS without reprojecting it. An unstated CRS is taken as fine. */
export function isRenderableCrs(crs: unknown): boolean {
    return typeof crs !== 'string' || RENDERABLE_CRS.has(normalizeCrs(crs));
}

/** The id a basemap style may carry on an empty `symbol` layer to say where its labels begin. */
export const LABEL_BOUNDARY_ID = 'cng:label-boundary';

/**
 * The index at which overlays in the `below-labels` slot are inserted: the declared boundary where a
 * basemap publishes one, else the first `symbol` layer that draws text, since a basemap's first
 * `symbol` layer is often a road shield or a one-way arrow sitting far below the labels.
 *
 * The declared boundary is located by its id and never by position, which is why a style's layer
 * count is never significant here.
 */
export function labelBoundaryIndex(layers: LayerSpecification[]): number {
    const declared = layers.findIndex(layer => layer.id === LABEL_BOUNDARY_ID);
    if (declared >= 0) return declared;

    const labelled = layers.findIndex(layer => layer.type === 'symbol' && !!layer.layout?.['text-field']);
    if (labelled >= 0) return labelled;

    const symbol = layers.findIndex(layer => layer.type === 'symbol');
    return symbol >= 0 ? symbol : layers.length;
}

/**
 * Whether a layer's source delivers vector data rather than rendered pixels.
 *
 * A tiled source says so in `data_type`, which is only recommended and so often missing; the
 * fallback is that a layer carrying a style was meant to draw data, since the specification forbids
 * a style where the source delivers imagery.
 */
export function deliversVectorData(layer: MapDocumentLayer, warnings: MapDocumentWarning[], source: MapDocumentSource = layer.source): boolean {
    if (!DATA_SOURCE_TYPES.has(source.type) || UNSUPPORTED_SOURCE_TYPES[source.type]) return false;
    if (source.type === 'xyz') return source.format === 'mvt';
    if (source.type === 'geojson' || source.type === 'geoparquet' || source.type === 'flatgeobuf') return true;
    if (source.data_type) return source.data_type === 'vector';

    const inferred = !!layer.style;
    warnings.push({
        layerId: layer.id,
        message: `\`${source.type}\` source has no \`data_type\`; assuming ${inferred ? 'vector, because the layer has a style' : 'raster, because the layer has no style'}.`
    });
    return inferred;
}

/** The tile URL templates an `xyz` source expands to, one per `{s}` server if it names any. */
function expandServers(href: string, servers?: string[]): string[] {
    if (!servers?.length || !href.includes('{s}')) return [href];
    return servers.map(server => href.split('{s}').join(server));
}

/**
 * Why this renderer cannot draw a delivery, or nothing when it can: data the document does not carry,
 * a format it has no reader for, a grid it cannot reproject, or a protocol-backed format whose
 * protocol the application never registered.
 */
function unreadableReason(source: MapDocumentSource): string | undefined {
    if (source.type === 'local') {
        return `the data is the local file \`${source.name ?? 'unnamed'}\`, which the document does not carry.`;
    }

    // A set outside WebMercatorQuad's family cannot be rewritten to XYZ at all, so a reader is owed
    // the set's name rather than the generic message about the tileset document.
    if (source.type === 'ogc-tiles' && source.tile_matrix_set && !WEB_MERCATOR_QUAD_LIKE.has(source.tile_matrix_set)) {
        return `the tileset's \`tile_matrix_set\` is \`${source.tile_matrix_set}\`, which this renderer has no tile-matrix-set implementation for.`;
    }

    const unsupported = UNSUPPORTED_SOURCE_TYPES[source.type];
    if (unsupported) return unsupported;

    // A COG's CRS is internal to the file, so a document stating it is doing a reader a favour: it is
    // the one chance to skip a UTM COG before fetching a header, rather than drawing it in the wrong place.
    if (source.type === 'cog' && !isRenderableCrs(source.crs)) {
        return `the COG's \`crs\` is \`${source.crs}\`, which this renderer cannot reproject.`;
    }

    const viaProtocol = PROTOCOL_SOURCE_TYPES[source.type];
    if (viaProtocol && !getProtocol(viaProtocol.protocol)) return viaProtocol.message;

    return undefined;
}

/** The alternates of a source, in the order a client should attempt them. */
function orderAlternates(source: MapDocumentSource): MapDocumentSource[] {
    return (source.alternates ?? [])
        .map((alternate, index) => ({alternate, index}))
        .sort((a, b) =>
            (DELIVERY_PURPOSE_RANK[a.alternate.purpose ?? 'primary'] ?? 1) -
            (DELIVERY_PURPOSE_RANK[b.alternate.purpose ?? 'primary'] ?? 1) ||
            a.index - b.index)
        .map(entry => entry.alternate);
}

/**
 * Which delivery of a layer's data this renderer draws: the canonical source wherever it can read
 * it, and otherwise the first of its `alternates` it can.
 *
 * The specification makes choice a pure function of the document and the client's capabilities —
 * nothing is fetched to decide — and says a client takes the first delivery it renders *natively*.
 * The canonical source therefore wins whenever it is readable, however cheap an alternate claims to
 * be: a `faster` entry is a failover target here, not an optimisation, because this renderer has no
 * way to measure the claim. Failover after a delivery errors at load time is a separate mechanism
 * the specification allows a client to skip, and this one does: a chosen delivery that 404s is a
 * source error like any other.
 */
export function chooseDelivery(layer: MapDocumentLayer, warnings: MapDocumentWarning[]): MapDocumentSource | undefined {
    const primary = layer.source;
    const reason = unreadableReason(primary);
    if (!reason) return primary;

    const alternates = orderAlternates(primary);
    const chosen = alternates.find(alternate => !unreadableReason(alternate));
    if (chosen) {
        const purpose = chosen.purpose ? ` (purpose \`${chosen.purpose}\`)` : '';
        warnings.push({
            layerId: layer.id,
            message: `Drawn from the \`${chosen.type}\` delivery${purpose}; \`${primary.type}\` is not readable by MapLibre GL JS.`
        });
        return chosen;
    }

    const tried = [primary, ...alternates].map(delivery => `\`${delivery.type}\``).join(', ');
    warnings.push({
        layerId: layer.id,
        message: alternates.length ?
            `Skipped: ${reason} No alternate delivery is readable either (tried ${tried}).` :
            `Skipped: ${reason}`
    });
    return undefined;
}

/**
 * Turns a chosen delivery into a MapLibre source, or returns nothing and explains why.
 *
 * The delivery's own fields drive this — `href`, `data_type`, `format`, the `xyz` tiling hints —
 * because the specification keys style binding on the delivery a client renders rather than on the
 * canonical source.
 */
function buildSource(
    layer: MapDocumentLayer,
    source: MapDocumentSource,
    vector: boolean,
    baseUrl: string | undefined,
    warnings: MapDocumentWarning[]
): SourceSpecification | undefined {
    const href = source.href ?
        (source.type === 'xyz' ? resolveTemplate(source.href, baseUrl) : resolveReference(source.href, baseUrl)) :
        undefined;
    const attribution = layer.attribution;

    if (source.type === 'geojson') {
        return {type: 'geojson', data: (source.data ?? href) as never, attribution};
    }

    if (source.type === 'xyz') {
        const tiles = expandServers(href, source.servers);
        const common = {
            tiles,
            minzoom: source.min_tile_zoom,
            maxzoom: source.max_tile_zoom,
            bounds: source.bounds as [number, number, number, number],
            scheme: source.scheme,
            attribution
        };
        return source.format === 'mvt' ? {type: 'vector', ...common} : {type: 'raster', tileSize: 256, ...common};
    }

    if (source.type === 'tilejson') {
        return vector ?
            {type: 'vector', url: href, attribution} :
            {type: 'raster', url: href, tileSize: 256, attribution};
    }

    if (source.type === 'pmtiles') {
        return vector ?
            {type: 'vector', url: `pmtiles://${href}`, attribution} :
            {type: 'raster', url: `pmtiles://${href}`, tileSize: 256, attribution};
    }

    if (source.type === 'cog') {
        // Only the four required ones are named: a reader told `rescale` was dropped knows the picture
        // is wrong, and one told a parameter the document never wrote was dropped learns nothing.
        const dropped = COG_RENDER_PARAMETERS.filter(parameter => source[parameter] !== undefined);
        if (dropped.length) {
            warnings.push({
                layerId: layer.id,
                message: `The source's render parameters (${dropped.map(parameter => `\`${parameter}\``).join(', ')}) are not passed to the \`cog\` protocol, so the layer is drawn with the protocol's own defaults.`
            });
        }
        return {type: 'raster', url: `cog://${href}`, tileSize: 256, attribution};
    }

    warnings.push({
        layerId: layer.id,
        message: `Skipped: \`${source.type}\` is not a source type this renderer knows.`
    });
    return undefined;
}

/** Multiplies `opacity` into one paint property, wrapping an expression rather than replacing it. */
function multiplyOpacity(paint: Record<string, unknown>, property: string, opacity: number): void {
    const current = paint[property];
    if (current === undefined) {
        paint[property] = opacity;
    } else if (typeof current === 'number') {
        paint[property] = current * opacity;
    } else {
        paint[property] = ['*', opacity, current] as ExpressionSpecification;
    }
}

/** Applies a document layer's `opacity`, `visible` and zoom bounds to one of its style layers. */
function applyPresentation(styleLayer: LayerSpecification, layer: MapDocumentLayer, visible: boolean, warnings: MapDocumentWarning[]): void {
    const opacity = layer.opacity ?? 1;
    if (opacity !== 1) {
        const properties = OPACITY_PROPERTIES[styleLayer.type];
        if (!properties) {
            warnings.push({layerId: layer.id, message: `\`opacity\` cannot be applied to a \`${styleLayer.type}\` style layer, which has no opacity property.`});
        } else {
            const paint = {...(styleLayer as {paint?: Record<string, unknown>}).paint};
            for (const property of properties) multiplyOpacity(paint, property, opacity);
            (styleLayer as {paint?: Record<string, unknown>}).paint = paint;
        }
    }

    if (layer.minzoom !== undefined) styleLayer.minzoom = Math.max(styleLayer.minzoom ?? 0, layer.minzoom);
    if (layer.maxzoom !== undefined) styleLayer.maxzoom = Math.min(styleLayer.maxzoom ?? 24, layer.maxzoom);

    if (!visible || styleLayer.layout?.visibility === 'none') {
        styleLayer.layout = {...styleLayer.layout, visibility: 'none'};
    }

    const overrides = layer['maplibre:paint-overrides'];
    if (overrides) applyPaintOverrides(styleLayer, overrides);
}

/** Rewrites the literal image names of a style layer into a namespaced sprite's. */
function namespaceImageNames(styleLayer: LayerSpecification, spriteId: string): void {
    const properties: Array<[Record<string, unknown> | undefined, string]> = [
        [styleLayer.layout, 'icon-image'],
        [(styleLayer as {paint?: Record<string, unknown>}).paint, 'fill-pattern'],
        [(styleLayer as {paint?: Record<string, unknown>}).paint, 'line-pattern']
    ];
    for (const [holder, property] of properties) {
        if (holder && typeof holder[property] === 'string') holder[property] = `${spriteId}:${holder[property]}`;
    }
}

/** Whether a value is a JSON object, which is what a merge patch merges into rather than replaces. */
function isJSONObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * An RFC 7396 JSON Merge Patch: objects merge member by member, a `null` member deletes the member it
 * names, and anything else — a scalar, an array, an expression — replaces what it meets.
 */
export function mergePatch<T>(target: T, patch: unknown): T {
    if (!isJSONObject(patch)) return patch as T;

    const merged: Record<string, unknown> = isJSONObject(target) ? {...target} : {};
    for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete merged[key];
        else merged[key] = mergePatch(merged[key], value);
    }
    return merged as T;
}

/**
 * The style layers of a stylesheet that draw a given source, with the inline layers of a `style`
 * object patching those of the stylesheet it also names.
 *
 * The patch is per layer id and is a merge patch, not a replacement: "change one colour and keep the
 * publisher's stylesheet" is the case the form exists for. An inline layer naming an id the
 * stylesheet does not contain is ignored — an override is a statement about something that exists —
 * while a `style` with no `href` is not an override at all and contributes all of its layers.
 */
function bindStyleLayers(layer: MapDocumentLayer, resources: MapDocumentResources): LayerSpecification[] {
    const inline = layer.style?.layers ?? [];
    if (!layer.style?.href) return inline;

    const referenced = resources.layerStyles?.[layer.id]?.layers ?? [];
    return referenced.map(styleLayer => {
        const override = inline.find(candidate => candidate.id === styleLayer.id);
        return override ? mergePatch(styleLayer, override) : styleLayer;
    });
}

/**
 * How a data source with no style is drawn: the specification's normative default portrayal,
 * transcribed from `examples/default-portrayal.style.json`, so that two clients drawing the same
 * style-less layer draw the same thing. The colours and the geometry-type filters are the
 * specification's and are not this renderer's to taste.
 *
 * A vector tile source's layer names are not in the document, so a tiled layer is portrayed only
 * where its delivery names them in `source_layers` and is reported rather than guessed at otherwise.
 */
function defaultPortrayal(sourceId: string, sourceLayer?: string): LayerSpecification[] {
    const prefix = sourceLayer ? `${sourceLayer}:` : '';
    const common = sourceLayer ? {source: sourceId, 'source-layer': sourceLayer} : {source: sourceId};

    return [
        {
            ...common,
            id: `${prefix}default-fill`,
            type: 'fill',
            filter: ['==', ['geometry-type'], 'Polygon'],
            paint: {'fill-color': '#4a6f8a', 'fill-opacity': 0.35}
        },
        {
            ...common,
            id: `${prefix}default-fill-outline`,
            type: 'line',
            filter: ['==', ['geometry-type'], 'Polygon'],
            layout: {'line-join': 'round'},
            paint: {'line-color': '#2c4557', 'line-width': 1}
        },
        {
            ...common,
            id: `${prefix}default-line`,
            type: 'line',
            filter: ['==', ['geometry-type'], 'LineString'],
            layout: {'line-cap': 'round', 'line-join': 'round'},
            paint: {'line-color': '#2c4557', 'line-width': 1.5}
        },
        {
            ...common,
            id: `${prefix}default-circle`,
            type: 'circle',
            filter: ['==', ['geometry-type'], 'Point'],
            paint: {'circle-color': '#4a6f8a', 'circle-radius': 4, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1}
        }
    ];
}

/**
 * Which members of an exclusive group lose the slot, each mapped to the member that took it: at most
 * one member stays visible, the last in render order. A reader asking why a layer went away is asking
 * which other layer it went away for.
 */
function resolveGroupVisibility(doc: MapDocumentSpecification): Map<string, string> {
    const hidden = new Map<string, string>();
    const exclusive = (doc.groups ?? []).filter(group => group.visibility_mode === 'exclusive');

    for (const group of exclusive) {
        const members = (doc.layers ?? []).filter(layer => layer.group === group.id && (layer.visible ?? true));
        const winner = members[members.length - 1];
        for (const member of members.slice(0, -1)) hidden.set(member.id, winner.id);
    }
    return hidden;
}

/**
 * How a layer that was drawn came out, from what happened while it was built: a warning against the
 * layer means it was drawn, but not as authored.
 *
 * `hidden` and `hidden-by-group` stay separate because readers ask different questions about them —
 * "I turned that off" against "why did that one go away" — and the group case names the member that
 * took the slot.
 */
function layerStatus(
    layer: MapDocumentLayer,
    visible: boolean,
    hiddenBy: string | undefined,
    layerWarnings: MapDocumentWarning[]
): Pick<MapDocumentLayerState, 'status' | 'reason'> {
    if (hiddenBy) return {status: 'hidden-by-group', reason: `\`${hiddenBy}\` is the visible member of group \`${layer.group}\`.`};
    if (!visible) return {status: 'hidden'};

    const reasons = layerWarnings.filter(warning => warning.layerId === layer.id).map(warning => warning.message);
    return reasons.length ? {status: 'approximated', reason: reasons.join(' ')} : {status: 'loaded'};
}

/** The state of a layer that was not drawn at all, carrying the reason it was not as the specification asks. */
function skippedState(layer: MapDocumentLayer, layerWarnings: MapDocumentWarning[]): MapDocumentLayerState {
    const reasons = layerWarnings.filter(warning => warning.layerId === layer.id).map(warning => warning.message);
    return {
        id: layer.id,
        title: layer.title ?? layer.id,
        status: 'skipped',
        reason: reasons.join(' ') || undefined,
        styleLayerIds: [],
        visible: false,
        group: layer.group,
        attribution: layer.attribution,
        legend: layer.legend
    };
}

/** The style a basemap layer becomes, which for a `maplibre-style` source is the document itself. */
function buildBasemapStyle(doc: MapDocumentSpecification, resources: MapDocumentResources, baseUrl: string | undefined, warnings: MapDocumentWarning[]): StyleSpecification {
    const blank: StyleSpecification = {version: 8, sources: {}, layers: []};
    const basemap = doc.basemap;
    if (!basemap) return blank;

    if (basemap.source.type === 'maplibre-style') {
        const basemapStyle = resources.basemapStyle;
        if (!basemapStyle) {
            warnings.push({layerId: basemap.id, message: 'Basemap style document was not resolved; showing the overlays over a blank canvas.'});
            return blank;
        }
        const style = {...basemapStyle, sources: {...basemapStyle.sources}, layers: [...basemapStyle.layers]};
        for (const key of BASEMAP_IGNORED_KEYS) delete style[key];
        return style;
    }

    const delivery = chooseDelivery(basemap, warnings);
    if (!delivery) return blank;

    const source = buildSource(basemap, delivery, deliversVectorData(basemap, warnings, delivery), baseUrl, warnings);
    if (!source) return blank;

    const sourceId = basemap.id;
    if (source.type !== 'raster') {
        warnings.push({layerId: basemap.id, message: 'A basemap that delivers vector data needs a style to be drawn; showing the overlays over a blank canvas.'});
        return blank;
    }

    return {
        version: 8,
        sources: {[sourceId]: source},
        layers: [{id: `${basemap.id}:raster`, type: 'raster', source: sourceId}]
    };
}

/**
 * Turns a map document and the documents it points at into one MapLibre style, following the
 * specification's rendering algorithm: a basemap, overlays interleaved at its label boundary, and
 * every style layer namespaced to the document layer that contributed it.
 *
 * It fetches nothing, which is what makes it testable and what lets a renderer that resolves
 * documents its own way reuse it; {@link buildMapDocumentStyle} is the fetching half.
 */
export function mergeMapDocument(
    doc: MapDocumentSpecification,
    resources: MapDocumentResources = {},
    options: MapDocumentOptions = {}
): BuiltMapDocument {
    const warnings: MapDocumentWarning[] = [];
    const baseUrl = documentBase(doc, options);
    const style = buildBasemapStyle(doc, resources, baseUrl, warnings);

    const boundary = labelBoundaryIndex(style.layers);
    const basemapLayers = style.layers;
    const below: LayerSpecification[] = [];
    const above: LayerSpecification[] = [];
    const states: MapDocumentLayerState[] = [];
    const hiddenByGroup = resolveGroupVisibility(doc);

    const sprites = coerceSprite(style.sprite);
    let glyphs = style.glyphs;
    const fontFaces = {...style['font-faces']};

    for (const layer of doc.layers ?? []) {
        const slot = layer.slot === 'above-labels' ? above : below;
        const visible = (layer.visible ?? true) && !hiddenByGroup.has(layer.id);
        const stylesheet = layer.style?.href ? resources.layerStyles?.[layer.id] : undefined;
        const firstWarning = warnings.length;

        /** The status of a layer that was drawn, read off what happened while it was being built. */
        const drawn = (): Pick<MapDocumentLayerState, 'status' | 'reason'> =>
            layerStatus(layer, visible, hiddenByGroup.get(layer.id), warnings.slice(firstWarning));

        if (layer.source.type === 'maplibre-style') {
            const state = embedStyleAsLayer(layer, resources, slot, style, visible, warnings);
            states.push(state ?
                {...state, ...drawn()} :
                skippedState(layer, warnings.slice(firstWarning)));
            continue;
        }

        const delivery = chooseDelivery(layer, warnings);
        if (!delivery) {
            states.push(skippedState(layer, warnings.slice(firstWarning)));
            continue;
        }

        const deliversData = deliversVectorData(layer, warnings, delivery);
        const source = buildSource(layer, delivery, deliversData, baseUrl, warnings);
        if (!source) {
            states.push(skippedState(layer, warnings.slice(firstWarning)));
            continue;
        }

        const sourceId = layer.id;
        style.sources[sourceId] = source;

        let styleLayers = bindStyleLayers(layer, resources);
        if (!deliversData) {
            styleLayers = styleLayers.length ? styleLayers : [{id: 'raster', type: 'raster', source: sourceId}];
        } else if (!styleLayers.length) {
            if (delivery.type === 'geojson') {
                styleLayers = defaultPortrayal(sourceId);
            } else if (delivery.source_layers?.length) {
                styleLayers = delivery.source_layers.flatMap(sourceLayer => defaultPortrayal(sourceId, sourceLayer));
            } else {
                warnings.push({layerId: layer.id, message: 'Skipped: a tiled data source with no style cannot be drawn, because the document does not name its source-layers.'});
                delete style.sources[sourceId];
                states.push(skippedState(layer, warnings.slice(firstWarning)));
                continue;
            }
        }

        const named = delivery.type === 'pmtiles' || delivery.type === 'tilejson' || (delivery.type === 'xyz' && delivery.format === 'mvt');
        const restriction = delivery.source_layers;
        const styleLayerIds: string[] = [];
        const unbound: string[] = [];

        for (const original of styleLayers) {
            // `source_layers` is authoritative and restricts binding without anything being fetched —
            // but it says which of the data's layers are in play, not that a style layer must name
            // one. A style layer naming no `source-layer` at all is therefore kept: it is the
            // *unbound* layer that loses the map, and dropping it is the reading that empties a map.
            const sourceLayer = original['source-layer'];
            if (named && restriction && sourceLayer !== undefined && !restriction.includes(sourceLayer)) {
                unbound.push(original.id);
                continue;
            }

            const styleLayer = structuredClone<LayerSpecification>(original);
            styleLayer.id = `${layer.id}:${original.id}`;
            (styleLayer as {source?: string}).source = sourceId;
            if (!named) delete (styleLayer as {'source-layer'?: string})['source-layer'];

            if (stylesheet?.sprite) namespaceImageNames(styleLayer, layer.id);
            applyPresentation(styleLayer, layer, visible, warnings);

            slot.push(styleLayer);
            styleLayerIds.push(styleLayer.id);
        }

        // A reader who sees less than the stylesheet promised should learn it was `source_layers`
        // and not the style; the count is what the specification asks a client to report.
        if (unbound.length) {
            warnings.push({
                layerId: layer.id,
                message: `\`source_layers\` left ${unbound.length} of the stylesheet's layers unbound (${unbound.map(id => `\`${id}\``).join(', ')}); they name source-layers it does not list.`
            });
        }

        if (stylesheet?.sprite) sprites.push(...coerceSprite(stylesheet.sprite, layer.id));
        if (!glyphs && stylesheet?.glyphs) glyphs = stylesheet.glyphs;
        for (const [family, face] of Object.entries(stylesheet?.['font-faces'] ?? {})) fontFaces[family] = face;

        states.push({
            id: layer.id,
            title: layer.title ?? layer.id,
            ...drawn(),
            styleLayerIds,
            sourceId,
            visible,
            group: layer.group,
            attribution: layer.attribution,
            popup: deliversData ? layer.popup : undefined,
            tooltip: deliversData ? layer.tooltip : undefined,
            highlight: deliversData ? layer.highlight : undefined,
            legend: layer.legend
        });
    }

    style.layers = [...basemapLayers.slice(0, boundary), ...below, ...basemapLayers.slice(boundary), ...above];
    if (sprites.length) style.sprite = sprites.length === 1 && sprites[0].id === 'default' ? sprites[0].url : sprites;
    if (glyphs) style.glyphs = glyphs;
    if (Object.keys(fontFaces).length) style['font-faces'] = fontFaces;

    applyMapLibreExtension(style, doc);

    return {style, attribution: doc.attribution, layers: states, statuses: documentStatuses(warnings), warnings};
}

/**
 * The statuses that belong to the document rather than to any one layer, from the warnings that name
 * no layer: the document was drawn, but something it asked for was not honoured.
 */
function documentStatuses(warnings: MapDocumentWarning[]): MapDocumentStatus[] {
    return warnings
        .filter(warning => warning.layerId === undefined)
        .map(warning => ({status: 'approximated', reason: warning.message}));
}

/** A style's `sprite`, as the array form, with each entry's id namespaced to a document layer. */
function coerceSprite(sprite: StyleSpecification['sprite'], layerId?: string): Array<{id: string; url: string}> {
    if (!sprite) return [];
    if (typeof sprite === 'string') return [{id: layerId ?? 'default', url: sprite}];
    return sprite.map(entry => ({id: layerId ? `${layerId}:${entry.id}` : entry.id, url: entry.url}));
}

/**
 * Embeds a whole style document as one overlay layer: its sources and layer ids are namespaced to
 * the document layer, so two layers may name the same style without colliding.
 */
function embedStyleAsLayer(
    layer: MapDocumentLayer,
    resources: MapDocumentResources,
    slot: LayerSpecification[],
    style: StyleSpecification,
    visible: boolean,
    warnings: MapDocumentWarning[]
): Omit<MapDocumentLayerState, 'status' | 'reason'> | undefined {
    const embedded = resources.layerSourceStyles?.[layer.id];
    if (!embedded) {
        warnings.push({layerId: layer.id, message: 'Skipped: the `maplibre-style` source was not resolved.'});
        return undefined;
    }

    for (const [sourceId, source] of Object.entries(embedded.sources)) {
        style.sources[`${layer.id}:${sourceId}`] = source;
    }

    const styleLayerIds: string[] = [];
    for (const original of embedded.layers) {
        // A background covers everything below it, which for an overlay means the basemap.
        if (original.type === 'background') continue;

        const styleLayer = structuredClone<LayerSpecification>(original);
        styleLayer.id = `${layer.id}:${original.id}`;
        const source = (original as {source?: string}).source;
        if (source) (styleLayer as {source?: string}).source = `${layer.id}:${source}`;
        applyPresentation(styleLayer, layer, visible, warnings);
        slot.push(styleLayer);
        styleLayerIds.push(styleLayer.id);
    }

    return {
        id: layer.id,
        title: layer.title ?? layer.id,
        styleLayerIds,
        visible,
        group: layer.group,
        attribution: layer.attribution
    };
}

/** Fetches a JSON document the way the rest of the library fetches style documents. */
async function fetchJSON<T>(url: string): Promise<T> {
    const response = await getJSON<T>({url}, new AbortController());
    return response.data;
}

/**
 * Resolves the documents a map document points at and merges them into one style.
 *
 * A document that names a stylesheet or a basemap style the client cannot fetch still produces a
 * style: the failure is reported as a warning against the layer it belongs to, and the rest of the
 * map renders.
 */
export async function buildMapDocumentStyle(
    doc: MapDocumentSpecification,
    options: MapDocumentOptions = {}
): Promise<BuiltMapDocument> {
    const baseUrl = documentBase(doc, options);
    const resources: MapDocumentResources = {layerStyles: {}, layerSourceStyles: {}};
    const failures: MapDocumentWarning[] = [];

    const pending: Array<Promise<void>> = [];

    const basemap = doc.basemap;
    if (basemap?.source.type === 'maplibre-style' && basemap.source.href) {
        const url = resolveReference(basemap.source.href, baseUrl);
        pending.push(fetchJSON<StyleSpecification>(url).then(
            style => {
                resources.basemapStyle = style;
            },
            error => {
                failures.push({layerId: basemap.id, message: `Basemap style ${url} could not be loaded: ${error.message}`});
            }
        ));
    }

    for (const layer of doc.layers ?? []) {
        if (layer.source.type === 'maplibre-style' && layer.source.href) {
            const url = resolveReference(layer.source.href, baseUrl);
            pending.push(fetchJSON<StyleSpecification>(url).then(
                style => {
                    resources.layerSourceStyles[layer.id] = style;
                },
                error => {
                    failures.push({layerId: layer.id, message: `Style ${url} could not be loaded: ${error.message}`});
                }
            ));
        }
        if (!layer.style?.href) continue;

        const url = resolveReference(layer.style.href, baseUrl);
        pending.push(fetchJSON<StyleSpecification>(url).then(
            style => {
                resources.layerStyles[layer.id] = style;
            },
            error => {
                failures.push({layerId: layer.id, message: `Stylesheet ${url} could not be loaded: ${error.message}`});
            }
        ));
    }

    await Promise.all(pending);

    const built = mergeMapDocument(doc, resources, options);
    built.warnings.unshift(...failures);
    return built;
}
