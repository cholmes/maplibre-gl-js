import type {
    LightSpecification,
    ProjectionSpecification,
    RasterDEMSourceSpecification,
    SkySpecification,
    StyleSpecification,
    TransitionSpecification
} from '@maplibre/maplibre-gl-style-spec';
import type {LayerSpecification} from '@maplibre/maplibre-gl-style-spec';

/** The JSON Schema URI that identifies the `maplibre:` vendor extension in a document's `extensions`. */
export const MAPLIBRE_EXTENSION_SCHEMA = 'https://cholmes.github.io/cng-map-spec/extensions/maplibre/v0.1.0/schema.json';

/**
 * Terrain as the extension carries it: the core specification has no digital-elevation source type,
 * so the extension names the source itself rather than pointing at a layer.
 */
export type MapLibreTerrainExtension = {
    source: RasterDEMSourceSpecification;
    exaggeration?: number;
};

/** Fields the `maplibre:` extension adds to a Map object. */
export type MapLibreMapDocumentExtension = {
    'maplibre:light'?: LightSpecification;
    /** Sky, horizon and atmosphere, which is also where MapLibre keeps fog. */
    'maplibre:sky'?: SkySpecification;
    'maplibre:terrain'?: MapLibreTerrainExtension;
    /** The display projection, including `globe`, which the core `projection` code cannot express. */
    'maplibre:projection'?: ProjectionSpecification;
    'maplibre:transition'?: TransitionSpecification;
};

/** Fields the `maplibre:` extension adds to a Layer object. */
export type MapLibreMapDocumentLayerExtension = {
    /**
     * Paint properties merged into every style layer this document layer expands to, which is how a
     * layer whose source delivers rendered imagery gets paint properties at all: the core
     * specification forbids `style` there.
     */
    'maplibre:paint-overrides'?: Record<string, unknown>;
};

/** The style source id the extension's terrain source is added under. */
export const TERRAIN_SOURCE_ID = 'maplibre-terrain-dem';

/**
 * Writes the map-level `maplibre:` fields into a built style, which is where every one of them has a
 * home: the extension exists because the core deliberately leaves these out, not because MapLibre
 * needs them handled specially.
 */
export function applyMapLibreExtension(style: StyleSpecification, extension: MapLibreMapDocumentExtension): void {
    if (extension['maplibre:light']) style.light = extension['maplibre:light'];
    if (extension['maplibre:sky']) style.sky = extension['maplibre:sky'];
    if (extension['maplibre:projection']) style.projection = extension['maplibre:projection'];
    if (extension['maplibre:transition']) style.transition = extension['maplibre:transition'];

    const terrain = extension['maplibre:terrain'];
    if (!terrain) return;

    style.sources[TERRAIN_SOURCE_ID] = terrain.source;
    style.terrain = {source: TERRAIN_SOURCE_ID, exaggeration: terrain.exaggeration};
}

/**
 * Merges a layer's `maplibre:paint-overrides` into a style layer, after the layer's own paint
 * properties and after the opacity multiplication, so an override says the last word.
 */
export function applyPaintOverrides(layer: LayerSpecification, overrides: Record<string, unknown>): void {
    const paintable = layer as {paint?: Record<string, unknown>};
    paintable.paint = {...paintable.paint, ...overrides};
}
