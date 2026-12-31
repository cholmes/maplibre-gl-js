import {afterEach, beforeEach, describe, expect, test} from 'vitest';
import {type FakeServer, fakeServer} from 'nise';
import {addProtocol, removeProtocol} from '../source/protocol_crud.ts';
import {buildMapDocumentStyle, deliversVectorData, labelBoundaryIndex, mergeMapDocument, resolveReference, resolveTemplate} from './build_style.ts';

import type {LayerSpecification, StyleSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {MapDocumentLayer, MapDocumentSpecification} from './map_document.ts';

function createDocument(layers: MapDocumentLayer[], overrides: Partial<MapDocumentSpecification> = {}): MapDocumentSpecification {
    return {
        map_version: '0.1.0',
        type: 'Map',
        title: 'Test map',
        layers,
        ...overrides
    };
}

function createBasemapStyle(layers: LayerSpecification[]): StyleSpecification {
    return {
        version: 8,
        glyphs: 'https://basemap.example.com/fonts/{fontstack}/{range}.pbf',
        sources: {basemap: {type: 'vector', url: 'https://basemap.example.com/tiles.json'}},
        layers
    };
}

function createGeoJSONLayer(id: string, overrides: Partial<MapDocumentLayer> = {}): MapDocumentLayer {
    return {
        id,
        source: {type: 'geojson', href: 'https://data.example.com/points.geojson'},
        style: {layers: [{id: 'points', type: 'circle', source: 'data', paint: {'circle-color': '#f00'}}]},
        ...overrides
    };
}

/** Registers a protocol handler that is never called: only its presence is under test. */
function registerProtocol(name: string): void {
    addProtocol(name, async () => ({data: new ArrayBuffer(0)}));
}

describe('mergeMapDocument', () => {
    afterEach(() => {
        removeProtocol('pmtiles');
        removeProtocol('cog');
    });

    test('namespaces every style layer id to the document layer that contributed it', () => {
        const {style} = mergeMapDocument(createDocument([createGeoJSONLayer('coffee'), createGeoJSONLayer('tea')]));

        expect(style.layers.map(layer => layer.id)).toEqual(['coffee:points', 'tea:points']);
    });

    test('replaces a style layer source with the document layer source', () => {
        const {style} = mergeMapDocument(createDocument([createGeoJSONLayer('coffee')]));

        expect(style.sources.coffee).toEqual({type: 'geojson', data: 'https://data.example.com/points.geojson', attribution: undefined});
        expect((style.layers[0] as {source: string}).source).toBe('coffee');
    });

    test('inserts a below-labels overlay under the first basemap layer that draws text', () => {
        const basemapStyle = createBasemapStyle([
            {id: 'background', type: 'background'},
            {id: 'road-arrows', type: 'symbol', source: 'basemap', layout: {'icon-image': 'arrow'}},
            {id: 'place-labels', type: 'symbol', source: 'basemap', layout: {'text-field': '{name}'}}
        ]);
        const doc = createDocument([createGeoJSONLayer('coffee')], {
            basemap: {id: 'basemap', source: {type: 'maplibre-style', href: 'https://basemap.example.com/style.json'}}
        });

        const {style} = mergeMapDocument(doc, {basemapStyle});

        expect(style.layers.map(layer => layer.id)).toEqual(['background', 'road-arrows', 'coffee:points', 'place-labels']);
    });

    test('puts an above-labels overlay after every basemap layer', () => {
        const basemapStyle = createBasemapStyle([
            {id: 'background', type: 'background'},
            {id: 'place-labels', type: 'symbol', source: 'basemap', layout: {'text-field': '{name}'}}
        ]);
        const doc = createDocument([createGeoJSONLayer('coffee', {slot: 'above-labels'})], {
            basemap: {id: 'basemap', source: {type: 'maplibre-style', href: 'https://basemap.example.com/style.json'}}
        });

        const {style} = mergeMapDocument(doc, {basemapStyle});

        expect(style.layers.map(layer => layer.id)).toEqual(['background', 'place-labels', 'coffee:points']);
    });

    test('keeps overlays in document order within a slot', () => {
        const doc = createDocument([
            createGeoJSONLayer('bottom'),
            createGeoJSONLayer('top', {slot: 'above-labels'}),
            createGeoJSONLayer('middle')
        ]);

        const {style} = mergeMapDocument(doc);

        expect(style.layers.map(layer => layer.id)).toEqual(['bottom:points', 'middle:points', 'top:points']);
    });

    test('ignores the camera and the lighting of a basemap style', () => {
        const basemapStyle = {
            ...createBasemapStyle([{id: 'background', type: 'background'}]),
            center: [10, 50] as [number, number],
            zoom: 4,
            light: {intensity: 0.9},
            sky: {'sky-color': '#000000'},
            projection: {type: 'globe' as const}
        };
        const doc = createDocument([], {
            basemap: {id: 'basemap', source: {type: 'maplibre-style', href: 'https://basemap.example.com/style.json'}}
        });

        const {style} = mergeMapDocument(doc, {basemapStyle});

        expect(style.center).toBeUndefined();
        expect(style.zoom).toBeUndefined();
        expect(style.light).toBeUndefined();
        expect(style.sky).toBeUndefined();
        expect(style.projection).toBeUndefined();
        expect(style.glyphs).toBe('https://basemap.example.com/fonts/{fontstack}/{range}.pbf');
    });

    test('multiplies a numeric opacity and wraps an expression in a multiplication', () => {
        const doc = createDocument([{
            id: 'flood',
            source: {type: 'geojson', href: 'https://data.example.com/flood.geojson'},
            opacity: 0.5,
            style: {
                layers: [
                    {id: 'flat', type: 'fill', source: 'data', paint: {'fill-opacity': 0.8}},
                    {id: 'graduated', type: 'fill', source: 'data', paint: {'fill-opacity': ['get', 'alpha']}},
                    {id: 'unset', type: 'fill', source: 'data'}
                ]
            }
        }]);

        const {style} = mergeMapDocument(doc);

        expect((style.layers[0] as {paint: Record<string, unknown>}).paint['fill-opacity']).toBeCloseTo(0.4);
        expect((style.layers[1] as {paint: Record<string, unknown>}).paint['fill-opacity']).toEqual(['*', 0.5, ['get', 'alpha']]);
        expect((style.layers[2] as {paint: Record<string, unknown>}).paint['fill-opacity']).toBe(0.5);
    });

    test('reports an opacity that a style layer type cannot carry', () => {
        const doc = createDocument([{
            id: 'relief',
            source: {type: 'xyz', href: 'https://dem.example.com/{z}/{x}/{y}.png'},
            opacity: 0.5,
            style: {layers: [{id: 'shade', type: 'hillshade', source: 'data'}]}
        }]);

        const {warnings} = mergeMapDocument(doc);

        expect(warnings).toEqual([{layerId: 'relief', message: '`opacity` cannot be applied to a `hillshade` style layer, which has no opacity property.'}]);
    });

    test('narrows a style layer zoom range rather than widening it', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {
            minzoom: 10,
            maxzoom: 16,
            style: {layers: [{id: 'points', type: 'circle', source: 'data', minzoom: 12, maxzoom: 22}]}
        })]);

        const {style} = mergeMapDocument(doc);

        expect(style.layers[0].minzoom).toBe(12);
        expect(style.layers[0].maxzoom).toBe(16);
    });

    test('hides a layer that is not visible when the map loads', () => {
        const {style} = mergeMapDocument(createDocument([createGeoJSONLayer('coffee', {visible: false})]));

        expect(style.layers[0].layout.visibility).toBe('none');
    });

    test('shows only the last visible member of an exclusive group', () => {
        const doc = createDocument([
            createGeoJSONLayer('aug-15', {group: 'flood'}),
            createGeoJSONLayer('aug-22', {group: 'flood'})
        ], {groups: [{id: 'flood', visibility_mode: 'exclusive'}]});

        const {style, layers} = mergeMapDocument(doc);

        expect(style.layers[0].layout.visibility).toBe('none');
        expect(style.layers[1].layout?.visibility).toBeUndefined();
        expect(layers.map(layer => layer.visible)).toEqual([false, true]);
    });

    test('leaves the members of an independent group alone', () => {
        const doc = createDocument([
            createGeoJSONLayer('aug-15', {group: 'flood'}),
            createGeoJSONLayer('aug-22', {group: 'flood'})
        ], {groups: [{id: 'flood'}]});

        const {layers} = mergeMapDocument(doc);

        expect(layers.map(layer => layer.visible)).toEqual([true, true]);
    });

    test('takes glyphs from the basemap ahead of a stylesheet that also declares them', () => {
        const basemapStyle = createBasemapStyle([{id: 'background', type: 'background'}]);
        const doc = createDocument([createGeoJSONLayer('coffee', {style: {href: 'https://styles.example.com/coffee.json'}})], {
            basemap: {id: 'basemap', source: {type: 'maplibre-style', href: 'https://basemap.example.com/style.json'}}
        });
        const layerStyles = {
            coffee: {
                glyphs: 'https://styles.example.com/fonts/{fontstack}/{range}.pbf',
                layers: [{id: 'points', type: 'circle', source: 'data'} as LayerSpecification]
            }
        };

        const {style} = mergeMapDocument(doc, {basemapStyle, layerStyles});

        expect(style.glyphs).toBe('https://basemap.example.com/fonts/{fontstack}/{range}.pbf');
    });

    test('takes glyphs from the first stylesheet that declares them when there is no basemap', () => {
        const doc = createDocument([
            createGeoJSONLayer('plain', {style: {href: 'https://styles.example.com/plain.json'}}),
            createGeoJSONLayer('labelled', {style: {href: 'https://styles.example.com/labelled.json'}})
        ]);
        const layerStyles = {
            plain: {layers: [{id: 'points', type: 'circle', source: 'data'} as LayerSpecification]},
            labelled: {
                glyphs: 'https://styles.example.com/fonts/{fontstack}/{range}.pbf',
                layers: [{id: 'labels', type: 'symbol', source: 'data'} as LayerSpecification]
            }
        };

        const {style} = mergeMapDocument(doc, {layerStyles});

        expect(style.glyphs).toBe('https://styles.example.com/fonts/{fontstack}/{range}.pbf');
    });

    test('merges the font-faces of every stylesheet', () => {
        const doc = createDocument([
            createGeoJSONLayer('one', {style: {href: 'https://styles.example.com/one.json'}}),
            createGeoJSONLayer('two', {style: {href: 'https://styles.example.com/two.json'}})
        ]);
        const layerStyles = {
            one: {'font-faces': {Inter: 'https://fonts.example.com/inter.woff2'}, layers: [{id: 'a', type: 'circle', source: 'data'} as LayerSpecification]},
            two: {'font-faces': {Noto: 'https://fonts.example.com/noto.woff2'}, layers: [{id: 'b', type: 'circle', source: 'data'} as LayerSpecification]}
        };

        const {style} = mergeMapDocument(doc, {layerStyles});

        expect(style['font-faces']).toEqual({
            Inter: 'https://fonts.example.com/inter.woff2',
            Noto: 'https://fonts.example.com/noto.woff2'
        });
    });

    test('gives each stylesheet sprite the owning layer id and rewrites its literal image names', () => {
        const basemapStyle = {
            ...createBasemapStyle([{id: 'background', type: 'background'}]),
            sprite: 'https://basemap.example.com/sprite'
        };
        const doc = createDocument([createGeoJSONLayer('coffee', {style: {href: 'https://styles.example.com/coffee.json'}})], {
            basemap: {id: 'basemap', source: {type: 'maplibre-style', href: 'https://basemap.example.com/style.json'}}
        });
        const layerStyles = {
            coffee: {
                sprite: 'https://styles.example.com/coffee-sprite',
                layers: [{id: 'icons', type: 'symbol', source: 'data', layout: {'icon-image': 'cup'}} as LayerSpecification]
            }
        };

        const {style} = mergeMapDocument(doc, {basemapStyle, layerStyles});

        expect(style.sprite).toEqual([
            {id: 'default', url: 'https://basemap.example.com/sprite'},
            {id: 'coffee', url: 'https://styles.example.com/coffee-sprite'}
        ]);
        expect(style.layers.find(layer => layer.id === 'coffee:icons').layout['icon-image']).toBe('coffee:cup');
    });

    test('patches a referenced style layer with the inline layer that shares its id', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {
            style: {
                href: 'https://styles.example.com/coffee.json',
                layers: [
                    {id: 'points', type: 'circle', source: 'data', paint: {'circle-color': '#00f'}},
                    {id: 'extra', type: 'circle', source: 'data'}
                ]
            }
        })]);
        const layerStyles = {
            coffee: {
                layers: [
                    {id: 'points', type: 'circle', source: 'data', paint: {'circle-color': '#f00'}} as LayerSpecification,
                    {id: 'halo', type: 'circle', source: 'data'} as LayerSpecification
                ]
            }
        };

        const {style} = mergeMapDocument(doc, {layerStyles});

        expect(style.layers.map(layer => layer.id)).toEqual(['coffee:points', 'coffee:halo']);
        expect((style.layers[0] as {paint: Record<string, unknown>}).paint['circle-color']).toBe('#00f');
    });

    test('merges an inline layer into the referenced one property by property', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {
            style: {
                href: 'https://styles.example.com/coffee.json',
                layers: [{id: 'points', type: 'circle', source: 'data', paint: {'circle-color': '#00f'}}]
            }
        })]);
        const layerStyles = {
            coffee: {
                layers: [{
                    id: 'points',
                    type: 'circle',
                    source: 'data',
                    paint: {'circle-color': '#f00', 'circle-radius': 7}
                } as LayerSpecification]
            }
        };

        const {style} = mergeMapDocument(doc, {layerStyles});

        expect((style.layers[0] as {paint: Record<string, unknown>}).paint).toEqual({'circle-color': '#00f', 'circle-radius': 7});
    });

    test('deletes the property an inline layer sets to null', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {
            style: {
                href: 'https://styles.example.com/coffee.json',
                layers: [{id: 'points', paint: {'circle-stroke-width': null}} as unknown as LayerSpecification]
            }
        })]);
        const layerStyles = {
            coffee: {
                layers: [{
                    id: 'points',
                    type: 'circle',
                    source: 'data',
                    paint: {'circle-color': '#f00', 'circle-stroke-width': 2}
                } as LayerSpecification]
            }
        };

        const {style} = mergeMapDocument(doc, {layerStyles});

        expect((style.layers[0] as {paint: Record<string, unknown>}).paint).toEqual({'circle-color': '#f00'});
    });

    test('ignores an inline layer whose id the referenced style does not contain', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {
            style: {
                href: 'https://styles.example.com/coffee.json',
                layers: [{id: 'roasters', type: 'circle', source: 'data'}]
            }
        })]);
        const layerStyles = {
            coffee: {layers: [{id: 'points', type: 'circle', source: 'data'} as LayerSpecification]}
        };

        const {style} = mergeMapDocument(doc, {layerStyles});

        expect(style.layers.map(layer => layer.id)).toEqual(['coffee:points']);
    });

    test('draws every inline layer of a style that references no stylesheet to patch', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {
            style: {
                layers: [
                    {id: 'points', type: 'circle', source: 'data'},
                    {id: 'halo', type: 'circle', source: 'data'}
                ]
            }
        })]);

        const {style} = mergeMapDocument(doc);

        expect(style.layers.map(layer => layer.id)).toEqual(['coffee:points', 'coffee:halo']);
    });

    test('drops source-layer where the source is a single set of features', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {
            style: {layers: [{id: 'points', type: 'circle', source: 'data', 'source-layer': 'shops'}]}
        })]);

        const {style} = mergeMapDocument(doc);

        expect(style.layers[0]['source-layer']).toBeUndefined();
    });

    test('keeps only the style layers that source_layers admits', () => {
        registerProtocol('pmtiles');
        const doc = createDocument([{
            id: 'coffee',
            source: {type: 'pmtiles', href: 'https://data.example.com/coffee.pmtiles', data_type: 'vector', source_layers: ['shops']},
            style: {
                layers: [
                    {id: 'shops', type: 'circle', source: 'data', 'source-layer': 'shops'},
                    {id: 'roasters', type: 'circle', source: 'data', 'source-layer': 'roasters'}
                ]
            }
        }]);

        const {style} = mergeMapDocument(doc);

        expect(style.layers.map(layer => layer.id)).toEqual(['coffee:shops']);
        expect(style.sources.coffee).toEqual({type: 'vector', url: 'pmtiles://https://data.example.com/coffee.pmtiles', attribution: undefined});
    });

    test('keeps a style layer that names no source-layer under a source_layers restriction', () => {
        registerProtocol('pmtiles');
        const doc = createDocument([{
            id: 'coffee',
            source: {type: 'pmtiles', href: 'https://data.example.com/coffee.pmtiles', data_type: 'vector', source_layers: ['shops']},
            style: {
                layers: [
                    {id: 'shops', type: 'circle', source: 'data', 'source-layer': 'shops'},
                    {id: 'roasters', type: 'circle', source: 'data', 'source-layer': 'roasters'},
                    {id: 'anything', type: 'circle', source: 'data'}
                ]
            }
        }]);

        const {style, layers} = mergeMapDocument(doc);

        expect(style.layers.map(layer => layer.id)).toEqual(['coffee:shops', 'coffee:anything']);
        expect(layers[0].status).toBe('approximated');
        expect(layers[0].reason).toMatch(/`source_layers` left 1 of the stylesheet's layers unbound \(`roasters`\)/);
    });

    test('says nothing about unbound layers when source_layers admits every one of them', () => {
        registerProtocol('pmtiles');
        const doc = createDocument([{
            id: 'coffee',
            source: {type: 'pmtiles', href: 'https://data.example.com/coffee.pmtiles', data_type: 'vector', source_layers: ['shops']},
            style: {layers: [{id: 'shops', type: 'circle', source: 'data', 'source-layer': 'shops'}]}
        }]);

        const {layers, warnings} = mergeMapDocument(doc);

        expect(warnings).toEqual([]);
        expect(layers[0].status).toBe('loaded');
    });

    test('skips an ogc-tiles layer rather than guessing a tile path from its href', () => {
        const doc = createDocument([{
            id: 'basins',
            source: {type: 'ogc-tiles', href: 'https://api.example.com/collections/basins/tiles/WebMercatorQuad', data_type: 'vector'}
        }]);

        const {style, layers} = mergeMapDocument(doc);

        expect(style.sources).toEqual({});
        expect(layers[0].status).toBe('skipped');
        expect(layers[0].reason).toMatch(/templated `item` link/);
    });

    test('names the tile matrix set when skipping an ogc-tiles layer that is not WebMercatorQuad', () => {
        const doc = createDocument([{
            id: 'basins',
            source: {
                type: 'ogc-tiles',
                href: 'https://api.example.com/collections/basins/tiles/WorldCRS84Quad',
                data_type: 'vector',
                tile_matrix_set: 'WorldCRS84Quad'
            }
        }]);

        const {layers} = mergeMapDocument(doc);

        expect(layers[0].status).toBe('skipped');
        expect(layers[0].reason).toMatch(/`WorldCRS84Quad`/);
    });

    test('skips a pmtiles layer when no pmtiles protocol is registered', () => {
        removeProtocol('pmtiles');
        const doc = createDocument([{
            id: 'coffee',
            source: {type: 'pmtiles', href: 'https://data.example.com/coffee.pmtiles', data_type: 'vector'}
        }]);

        const {style, layers, warnings} = mergeMapDocument(doc);

        expect(style.layers).toEqual([]);
        expect(layers).toMatchObject([{id: 'coffee', status: 'skipped', styleLayerIds: [], visible: false}]);
        expect(layers[0].reason).toMatch(/no `pmtiles` protocol is registered/);
        expect(warnings[0].message).toMatch(/no `pmtiles` protocol is registered/);
    });

    test('draws a cog through a registered protocol and says its render parameters are not applied', () => {
        registerProtocol('cog');
        const doc = createDocument([{
            id: 'flood',
            source: {type: 'cog', href: 'https://data.example.com/extent.tif', colormap_name: 'blues', rescale: [[0, 1]]}
        }]);

        const {style, warnings} = mergeMapDocument(doc);

        expect(style.sources.flood).toMatchObject({type: 'raster', url: 'cog://https://data.example.com/extent.tif'});
        expect(warnings[0].message).toMatch(/render parameters .* are not passed/);
    });

    test('names the render parameters it dropped and only the ones the source carries', () => {
        registerProtocol('cog');
        const doc = createDocument([{
            id: 'flood',
            source: {type: 'cog', href: 'https://data.example.com/extent.tif', bidx: [1], nodata: 0}
        }]);

        const {warnings} = mergeMapDocument(doc);

        expect(warnings[0].message).toBe('The source\'s render parameters (`bidx`, `nodata`) are not passed to the `cog` protocol, so the layer is drawn with the protocol\'s own defaults.');
    });

    test('says nothing about render parameters a cog source does not carry', () => {
        registerProtocol('cog');
        const doc = createDocument([{id: 'flood', source: {type: 'cog', href: 'https://data.example.com/extent.tif'}}]);

        const {layers, warnings} = mergeMapDocument(doc);

        expect(warnings).toEqual([]);
        expect(layers[0].status).toBe('loaded');
    });

    test('skips a cog in a CRS it cannot reproject, naming the CRS', () => {
        registerProtocol('cog');
        const doc = createDocument([{
            id: 'elevation',
            source: {type: 'cog', href: 'https://data.example.com/dem.tif', crs: 'EPSG:32633'}
        }]);

        const {style, layers, warnings} = mergeMapDocument(doc);

        expect(style.layers).toEqual([]);
        expect(layers[0]).toMatchObject({id: 'elevation', status: 'skipped'});
        expect(warnings[0].message).toMatch(/`EPSG:32633`, which this renderer cannot reproject/);
    });

    test('draws a cog whose CRS it does not have to reproject, Esri\'s spelling of Web Mercator included', () => {
        registerProtocol('cog');
        const doc = createDocument([
            {id: 'mercator', source: {type: 'cog', href: 'https://data.example.com/a.tif', crs: '102100'}},
            {id: 'geographic', source: {type: 'cog', href: 'https://data.example.com/b.tif', crs: 'EPSG:4326'}},
            {id: 'unstated', source: {type: 'cog', href: 'https://data.example.com/c.tif'}}
        ]);

        const {layers} = mergeMapDocument(doc);

        expect(layers.map(layer => layer.status)).toEqual(['loaded', 'loaded', 'loaded']);
    });

    test('skips a local source, naming the file the reader would have to supply', () => {
        const doc = createDocument([{id: 'rivers', source: {type: 'local', name: 'rivers.shp', size: 2847104}}]);

        const {style, layers, warnings} = mergeMapDocument(doc);

        expect(style.layers).toEqual([]);
        expect(layers[0]).toMatchObject({id: 'rivers', status: 'skipped'});
        expect(warnings[0].message).toMatch(/the local file `rivers.shp`, which the document does not carry/);
    });

    test('skips a source type it has never heard of rather than dropping the layer in silence', () => {
        const doc = createDocument([{
            id: 'mystery',
            source: {type: 'quantized-mesh' as never, href: 'https://data.example.com/terrain'}
        }]);

        const {style, layers, warnings} = mergeMapDocument(doc);

        expect(style.layers).toEqual([]);
        expect(layers[0]).toMatchObject({id: 'mystery', status: 'skipped'});
        expect(warnings[0].message).toBe('Skipped: `quantized-mesh` is not a source type this renderer knows.');
    });

    test('skips a cog when no cog protocol is registered', () => {
        const doc = createDocument([{id: 'flood', source: {type: 'cog', href: 'https://data.example.com/extent.tif'}}]);

        const {style, warnings} = mergeMapDocument(doc);

        expect(style.layers).toEqual([]);
        expect(warnings[0].message).toMatch(/no `cog` protocol is registered/);
    });

    test('skips a source type no renderer reads and keeps the rest of the map', () => {
        const doc = createDocument([
            {id: 'fields', source: {type: 'geoparquet', href: 'https://data.example.com/fields.parquet'}},
            createGeoJSONLayer('coffee')
        ]);

        const {style, warnings} = mergeMapDocument(doc);

        expect(style.layers.map(layer => layer.id)).toEqual(['coffee:points']);
        expect(warnings[0]).toEqual({layerId: 'fields', message: expect.stringContaining('GeoParquet is not readable')});
    });

    test('draws an unreadable primary source from the alternate delivery of the same data', () => {
        registerProtocol('pmtiles');
        const doc = createDocument([{
            id: 'counties',
            source: {
                type: 'geoparquet',
                href: 'https://data.example.com/counties.parquet',
                alternates: [
                    {type: 'pmtiles', href: 'https://data.example.com/counties.pmtiles', data_type: 'vector', source_layers: ['counties'], purpose: 'faster'},
                    {type: 'tilejson', href: 'https://tiles.example.com/counties.json', data_type: 'vector', purpose: 'fallback'}
                ]
            },
            style: {layers: [{id: 'income', type: 'fill', source: 'data', 'source-layer': 'counties'}]}
        }]);

        const {style, layers, warnings} = mergeMapDocument(doc);

        expect(style.sources.counties).toEqual({type: 'vector', url: 'pmtiles://https://data.example.com/counties.pmtiles', attribution: undefined});
        expect(style.layers.map(layer => layer.id)).toEqual(['counties:income']);
        expect(layers.map(layer => layer.id)).toEqual(['counties']);
        expect(warnings).toEqual([{layerId: 'counties', message: 'Drawn from the `pmtiles` delivery (purpose `faster`); `geoparquet` is not readable by MapLibre GL JS.'}]);
    });

    test('takes the chosen delivery\'s own fields, not the canonical source\'s', () => {
        const doc = createDocument([{
            id: 'counties',
            source: {
                type: 'geoparquet',
                href: 'https://data.example.com/counties.parquet',
                alternates: [{type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.pbf', format: 'mvt', max_tile_zoom: 12}]
            },
            style: {layers: [{id: 'income', type: 'fill', source: 'data', 'source-layer': 'counties'}]}
        }]);

        const {style} = mergeMapDocument(doc);

        expect(style.sources.counties).toMatchObject({type: 'vector', tiles: ['https://tiles.example.com/{z}/{x}/{y}.pbf'], maxzoom: 12});
        expect(style.layers[0]['source-layer']).toBe('counties');
    });

    test('prefers a faster alternate to a later plain one when the primary cannot be read', () => {
        const doc = createDocument([{
            id: 'counties',
            source: {
                type: 'flatgeobuf',
                href: 'https://data.example.com/counties.fgb',
                alternates: [
                    {type: 'tilejson', href: 'https://slow.example.com/counties.json', data_type: 'vector'},
                    {type: 'tilejson', href: 'https://fast.example.com/counties.json', data_type: 'vector', purpose: 'faster'}
                ]
            },
            style: {layers: [{id: 'income', type: 'fill', source: 'data', 'source-layer': 'counties'}]}
        }]);

        const {style} = mergeMapDocument(doc);

        expect(style.sources.counties).toEqual({type: 'vector', url: 'https://fast.example.com/counties.json', attribution: undefined});
    });

    test('keeps a readable primary source rather than a faster alternate', () => {
        registerProtocol('pmtiles');
        const doc = createDocument([{
            id: 'counties',
            source: {
                type: 'pmtiles',
                href: 'https://data.example.com/counties.pmtiles',
                data_type: 'vector',
                source_layers: ['counties'],
                alternates: [{type: 'tilejson', href: 'https://tiles.example.com/counties.json', data_type: 'vector', purpose: 'faster'}]
            },
            style: {layers: [{id: 'income', type: 'fill', source: 'data', 'source-layer': 'counties'}]}
        }]);

        const {style, warnings} = mergeMapDocument(doc);

        expect(style.sources.counties).toEqual({type: 'vector', url: 'pmtiles://https://data.example.com/counties.pmtiles', attribution: undefined});
        expect(warnings).toEqual([]);
    });

    test('skips a layer whose every delivery is unreadable with one warning naming what was tried', () => {
        const doc = createDocument([{
            id: 'counties',
            source: {
                type: 'geoparquet',
                href: 'https://data.example.com/counties.parquet',
                alternates: [
                    {type: 'flatgeobuf', href: 'https://data.example.com/counties.fgb'},
                    {type: 'wms', href: 'https://wms.example.com/', layers: ['counties'], purpose: 'fallback'}
                ]
            },
            style: {layers: [{id: 'income', type: 'fill', source: 'data', 'source-layer': 'counties'}]}
        }]);

        const {style, warnings} = mergeMapDocument(doc);

        expect(style.layers).toEqual([]);
        expect(warnings).toEqual([{
            layerId: 'counties',
            message: expect.stringContaining('No alternate delivery is readable either (tried `geoparquet`, `flatgeobuf`, `wms`).')
        }]);
    });

    test('gives a geojson layer with no style a default portrayal', () => {
        const doc = createDocument([{id: 'coffee', source: {type: 'geojson', data: {type: 'FeatureCollection', features: []}}}]);

        const {style} = mergeMapDocument(doc);

        expect(style.layers.map(layer => layer.id)).toEqual([
            'coffee:default-fill', 'coffee:default-fill-outline', 'coffee:default-line', 'coffee:default-circle'
        ]);
    });

    test('draws the default portrayal in the colours the specification fixes, outline and all', () => {
        const doc = createDocument([{id: 'coffee', source: {type: 'geojson', data: {type: 'FeatureCollection', features: []}}}]);

        const {style} = mergeMapDocument(doc);

        expect(style.layers).toEqual([
            {
                id: 'coffee:default-fill',
                type: 'fill',
                source: 'coffee',
                filter: ['==', ['geometry-type'], 'Polygon'],
                paint: {'fill-color': '#4a6f8a', 'fill-opacity': 0.35}
            },
            {
                id: 'coffee:default-fill-outline',
                type: 'line',
                source: 'coffee',
                filter: ['==', ['geometry-type'], 'Polygon'],
                layout: {'line-join': 'round'},
                paint: {'line-color': '#2c4557', 'line-width': 1}
            },
            {
                id: 'coffee:default-line',
                type: 'line',
                source: 'coffee',
                filter: ['==', ['geometry-type'], 'LineString'],
                layout: {'line-cap': 'round', 'line-join': 'round'},
                paint: {'line-color': '#2c4557', 'line-width': 1.5}
            },
            {
                id: 'coffee:default-circle',
                type: 'circle',
                source: 'coffee',
                filter: ['==', ['geometry-type'], 'Point'],
                paint: {'circle-color': '#4a6f8a', 'circle-radius': 4, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1}
            }
        ]);
    });

    test('gives a tiled data layer with no style the default portrayal once per named source-layer', () => {
        registerProtocol('pmtiles');
        const doc = createDocument([{
            id: 'places',
            source: {
                type: 'pmtiles',
                href: 'https://data.example.com/places.pmtiles',
                data_type: 'vector',
                source_layers: ['parks', 'paths']
            }
        }]);

        const {style, layers, warnings} = mergeMapDocument(doc);

        expect(style.layers.map(layer => layer.id)).toEqual([
            'places:parks:default-fill', 'places:parks:default-fill-outline', 'places:parks:default-line', 'places:parks:default-circle',
            'places:paths:default-fill', 'places:paths:default-fill-outline', 'places:paths:default-line', 'places:paths:default-circle'
        ]);
        expect(style.layers.map(layer => layer['source-layer'])).toEqual(['parks', 'parks', 'parks', 'parks', 'paths', 'paths', 'paths', 'paths']);
        expect(layers[0].status).toBe('loaded');
        expect(warnings).toEqual([]);
    });

    test('skips a tiled data layer with no style, whose source-layers the document never names', () => {
        registerProtocol('pmtiles');
        const doc = createDocument([{
            id: 'coffee',
            source: {type: 'pmtiles', href: 'https://data.example.com/coffee.pmtiles', data_type: 'vector'}
        }]);

        const {style, warnings} = mergeMapDocument(doc);

        expect(style.sources).toEqual({});
        expect(warnings[0].message).toMatch(/does not name its source-layers/);
    });

    test('draws a raster layer without any style', () => {
        const doc = createDocument([{
            id: 'satellite',
            source: {type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.webp', format: 'webp', max_tile_zoom: 18}
        }]);

        const {style} = mergeMapDocument(doc);

        expect(style.layers).toEqual([{id: 'satellite:raster', type: 'raster', source: 'satellite'}]);
        expect(style.sources.satellite).toMatchObject({type: 'raster', tiles: ['https://tiles.example.com/{z}/{x}/{y}.webp'], maxzoom: 18});
    });

    test('expands an xyz server list into one tile template per server', () => {
        const doc = createDocument([{
            id: 'osm',
            source: {type: 'xyz', href: 'https://{s}.tiles.example.com/{z}/{x}/{y}.png', servers: ['a', 'b']}
        }]);

        const {style} = mergeMapDocument(doc);

        expect(style.sources.osm).toMatchObject({
            tiles: ['https://a.tiles.example.com/{z}/{x}/{y}.png', 'https://b.tiles.example.com/{z}/{x}/{y}.png']
        });
    });

    test('synthesizes a style around a raster basemap', () => {
        const doc = createDocument([], {
            basemap: {id: 'satellite', source: {type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.webp', format: 'webp'}}
        });

        const {style} = mergeMapDocument(doc);

        expect(style.layers).toEqual([{id: 'satellite:raster', type: 'raster', source: 'satellite'}]);
    });

    test('resolves relative references against the document self link ahead of where it was fetched', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {source: {type: 'geojson', href: 'data/points.geojson'}})], {
            links: [{href: 'https://maps.example.com/maps/coffee.map.json', rel: 'self'}]
        });

        const {style} = mergeMapDocument(doc, {}, {baseUrl: 'https://mirror.example.net/coffee.map.json'});

        expect(style.sources.coffee).toMatchObject({data: 'https://maps.example.com/maps/data/points.geojson'});
    });

    test('embeds a whole style named as an overlay source under the layer id', () => {
        const doc = createDocument([{
            id: 'hillshade',
            source: {type: 'maplibre-style', href: 'https://styles.example.com/hillshade.json'},
            opacity: 0.5
        }]);
        const layerSourceStyles = {
            hillshade: {
                version: 8 as const,
                sources: {dem: {type: 'raster-dem' as const, url: 'https://dem.example.com/tiles.json'}},
                layers: [{id: 'shade', type: 'raster', source: 'dem'} as LayerSpecification]
            }
        };

        const {style, layers} = mergeMapDocument(doc, {layerSourceStyles});

        expect(Object.keys(style.sources)).toEqual(['hillshade:dem']);
        expect(style.layers[0]).toMatchObject({id: 'hillshade:shade', source: 'hillshade:dem', paint: {'raster-opacity': 0.5}});
        expect(layers[0].styleLayerIds).toEqual(['hillshade:shade']);
    });

    test('drops the background layer of an embedded overlay style, which would cover the basemap', () => {
        const basemapStyle = createBasemapStyle([{id: 'land', type: 'fill', source: 'basemap', 'source-layer': 'land'}]);
        const doc = createDocument([{
            id: 'weather',
            source: {type: 'maplibre-style', href: 'https://styles.example.com/weather.json'}
        }], {basemap: {id: 'basemap', source: {type: 'maplibre-style', href: 'https://basemap.example.com/style.json'}}});
        const layerSourceStyles = {
            weather: {
                version: 8 as const,
                sources: {radar: {type: 'raster' as const, tiles: ['https://radar.example.com/{z}/{x}/{y}.png']}},
                layers: [
                    {id: 'sky', type: 'background', paint: {'background-color': '#000'}} as LayerSpecification,
                    {id: 'radar', type: 'raster', source: 'radar'} as LayerSpecification
                ]
            }
        };

        const {style, layers} = mergeMapDocument(doc, {basemapStyle, layerSourceStyles});

        expect(style.layers.map(layer => layer.id)).toEqual(['land', 'weather:radar']);
        expect(layers[0].styleLayerIds).toEqual(['weather:radar']);
    });

    test('surfaces a layer tooltip and highlight for the embedder to wire', () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {
            popup: {attributes: ['name']},
            tooltip: {attributes: ['name']},
            highlight: true
        })]);

        const {layers} = mergeMapDocument(doc);

        expect(layers[0]).toMatchObject({
            popup: {attributes: ['name']},
            tooltip: {attributes: ['name']},
            highlight: true,
            status: 'loaded'
        });
    });

    test('leaves tooltip and highlight off a layer whose source delivers imagery', () => {
        const doc = createDocument([{
            id: 'satellite',
            source: {type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.webp', format: 'webp'},
            tooltip: {attributes: ['name']},
            highlight: true
        }]);

        const {layers} = mergeMapDocument(doc);

        expect(layers[0].tooltip).toBeUndefined();
        expect(layers[0].highlight).toBeUndefined();
    });

    test('reports a layer that was drawn as authored as loaded and one that was not as approximated', () => {
        registerProtocol('pmtiles');
        const doc = createDocument([
            createGeoJSONLayer('coffee'),
            {
                id: 'counties',
                source: {type: 'pmtiles', href: 'https://data.example.com/counties.pmtiles'},
                style: {layers: [{id: 'fill', type: 'fill', source: 'data', 'source-layer': 'counties'}]}
            }
        ]);

        const {layers} = mergeMapDocument(doc);

        expect(layers[0]).toMatchObject({id: 'coffee', status: 'loaded'});
        expect(layers[0].reason).toBeUndefined();
        expect(layers[1].status).toBe('approximated');
        expect(layers[1].reason).toMatch(/has no `data_type`/);
    });

    test('tells a layer the reader turned off from one whose group gave the slot away', () => {
        const doc = createDocument([
            createGeoJSONLayer('coffee', {visible: false}),
            createGeoJSONLayer('roads', {group: 'base'}),
            createGeoJSONLayer('paths', {group: 'base'})
        ], {groups: [{id: 'base', visibility_mode: 'exclusive'}]});

        const {layers} = mergeMapDocument(doc);

        expect(layers.map(layer => layer.status)).toEqual(['hidden', 'hidden-by-group', 'loaded']);
        expect(layers[1].reason).toBe('`paths` is the visible member of group `base`.');
    });

    test('writes the maplibre extension fields into the style', () => {
        const doc = createDocument([], {
            'maplibre:light': {intensity: 0.2},
            'maplibre:sky': {'sky-color': '#001133', 'fog-color': '#ffffff'},
            'maplibre:projection': {type: 'globe'},
            'maplibre:transition': {duration: 0},
            'maplibre:terrain': {
                source: {type: 'raster-dem', url: 'https://dem.example.com/tiles.json'},
                exaggeration: 1.5
            }
        });

        const {style} = mergeMapDocument(doc);

        expect(style.light).toEqual({intensity: 0.2});
        expect(style.sky).toEqual({'sky-color': '#001133', 'fog-color': '#ffffff'});
        expect(style.projection).toEqual({type: 'globe'});
        expect(style.transition).toEqual({duration: 0});
        expect(style.terrain).toEqual({source: 'maplibre-terrain-dem', exaggeration: 1.5});
        expect(style.sources['maplibre-terrain-dem']).toEqual({type: 'raster-dem', url: 'https://dem.example.com/tiles.json'});
    });

    test('merges layer paint overrides after the opacity multiplication', () => {
        const doc = createDocument([{
            id: 'satellite',
            source: {type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.webp', format: 'webp'},
            opacity: 0.5,
            'maplibre:paint-overrides': {'raster-opacity': 0.9, 'raster-resampling': 'nearest'}
        }]);

        const {style} = mergeMapDocument(doc);

        expect((style.layers[0] as {paint: Record<string, unknown>}).paint).toEqual({'raster-opacity': 0.9, 'raster-resampling': 'nearest'});
    });

    test('reports the map attribution rather than putting it in the style, which has nowhere for it', () => {
        const {style, attribution} = mergeMapDocument(createDocument([], {attribution: 'Composed by Example Org'}));

        expect(attribution).toBe('Composed by Example Org');
        expect(style.layers).toEqual([]);
    });
});

describe('labelBoundaryIndex', () => {
    test('prefers a declared boundary to the text-field heuristic, wherever it sits', () => {
        const layers = [
            {id: 'background', type: 'background'},
            {id: 'cng:label-boundary', type: 'symbol', source: 'basemap', 'source-layer': 'place', layout: {visibility: 'none'}},
            {id: 'shields', type: 'symbol', layout: {'text-field': '{ref}'}},
            {id: 'labels', type: 'symbol', layout: {'text-field': '{name}'}}
        ] as LayerSpecification[];

        expect(labelBoundaryIndex(layers)).toBe(1);
    });

    test('inserts a below-labels overlay immediately before a declared boundary', () => {
        const basemapStyle = createBasemapStyle([
            {id: 'land', type: 'fill', source: 'basemap', 'source-layer': 'land'},
            {id: 'cng:label-boundary', type: 'symbol', source: 'basemap', 'source-layer': 'place', layout: {visibility: 'none'}},
            {id: 'place-labels', type: 'symbol', source: 'basemap', layout: {'text-field': '{name}'}}
        ]);
        const doc = createDocument([createGeoJSONLayer('coffee')], {
            basemap: {id: 'basemap', source: {type: 'maplibre-style', href: 'https://basemap.example.com/style.json'}}
        });

        const {style} = mergeMapDocument(doc, {basemapStyle});

        expect(style.layers.map(layer => layer.id)).toEqual(['land', 'coffee:points', 'cng:label-boundary', 'place-labels']);
    });

    test('prefers a symbol layer that draws text over an earlier one that does not', () => {
        const layers = [
            {id: 'background', type: 'background'},
            {id: 'arrows', type: 'symbol', layout: {'icon-image': 'arrow'}},
            {id: 'labels', type: 'symbol', layout: {'text-field': '{name}'}}
        ] as LayerSpecification[];

        expect(labelBoundaryIndex(layers)).toBe(2);
    });

    test('falls back to the first symbol layer when none of them draws text', () => {
        const layers = [
            {id: 'background', type: 'background'},
            {id: 'arrows', type: 'symbol', layout: {'icon-image': 'arrow'}}
        ] as LayerSpecification[];

        expect(labelBoundaryIndex(layers)).toBe(1);
    });

    test('falls back to the end of a style with no symbol layer at all', () => {
        expect(labelBoundaryIndex([{id: 'background', type: 'background'}] as LayerSpecification[])).toBe(1);
    });
});

describe('deliversVectorData', () => {
    test('infers vector from the presence of a style when data_type is missing', () => {
        const warnings = [];
        const layer = {
            id: 'coffee',
            source: {type: 'pmtiles' as const, href: 'https://data.example.com/coffee.pmtiles'},
            style: {layers: [{id: 'points', type: 'circle', source: 'data'} as LayerSpecification]}
        };

        expect(deliversVectorData(layer, warnings)).toBe(true);
        expect(warnings[0].message).toMatch(/assuming vector, because the layer has a style/);
    });

    test('infers raster from the absence of a style when data_type is missing', () => {
        const warnings = [];
        const layer = {id: 'imagery', source: {type: 'pmtiles' as const, href: 'https://data.example.com/imagery.pmtiles'}};

        expect(deliversVectorData(layer, warnings)).toBe(false);
        expect(warnings[0].message).toMatch(/assuming raster, because the layer has no style/);
    });

    test('reads an xyz source from its format rather than from data_type', () => {
        const warnings = [];
        const layer = {id: 'roads', source: {type: 'xyz' as const, href: 'https://tiles.example.com/{z}/{x}/{y}.mvt', format: 'mvt' as const}};

        expect(deliversVectorData(layer, warnings)).toBe(true);
        expect(warnings).toEqual([]);
    });
});

describe('resolveTemplate', () => {
    test('leaves the placeholders of an absolute template alone', () => {
        expect(resolveTemplate('https://tiles.example.com/{z}/{x}/{y}.png', 'https://maps.example.com/coffee.map.json'))
            .toBe('https://tiles.example.com/{z}/{x}/{y}.png');
    });

    test('keeps the placeholders of a relative template unencoded', () => {
        expect(resolveTemplate('tiles/{z}/{x}/{y}.png', 'https://maps.example.com/maps/coffee.map.json'))
            .toBe('https://maps.example.com/maps/tiles/{z}/{x}/{y}.png');
    });
});

describe('resolveReference', () => {
    test('leaves a reference alone when the document has no base', () => {
        expect(resolveReference('data/points.geojson')).toBe('data/points.geojson');
    });

    test('resolves a relative reference against the document base', () => {
        expect(resolveReference('data/points.geojson', 'https://maps.example.com/maps/coffee.map.json'))
            .toBe('https://maps.example.com/maps/data/points.geojson');
    });

    test('leaves an absolute reference alone', () => {
        expect(resolveReference('https://data.example.com/points.geojson', 'https://maps.example.com/coffee.map.json'))
            .toBe('https://data.example.com/points.geojson');
    });
});

describe('buildMapDocumentStyle', () => {
    let server: FakeServer;

    beforeEach(() => {
        global.fetch = null;
        server = fakeServer.create();
    });

    afterEach(() => {
        server.restore();
    });

    test('fetches the basemap style and every stylesheet a layer names', async () => {
        const doc = createDocument([createGeoJSONLayer('coffee', {style: {href: 'styles/coffee.json'}})], {
            basemap: {id: 'basemap', source: {type: 'maplibre-style', href: 'https://basemap.example.com/style.json'}},
            links: [{href: 'https://maps.example.com/coffee.map.json', rel: 'self'}]
        });

        server.respondWith('https://basemap.example.com/style.json', [200, {'Content-Type': 'application/json'}, JSON.stringify(createBasemapStyle([{id: 'background', type: 'background'}]))]);
        server.respondWith('https://maps.example.com/styles/coffee.json', [200, {'Content-Type': 'application/json'}, JSON.stringify({version: 8, layers: [{id: 'points', type: 'circle', source: 'data'}]})]);

        const built = buildMapDocumentStyle(doc);
        await Promise.resolve();
        server.respond();
        const {style, warnings} = await built;

        expect(server.requests.map(request => request.url)).toEqual([
            'https://basemap.example.com/style.json',
            'https://maps.example.com/styles/coffee.json'
        ]);
        expect(style.layers.map(layer => layer.id)).toEqual(['background', 'coffee:points']);
        expect(warnings).toEqual([]);
    });

    test('reports a stylesheet that could not be fetched and draws its layer with the default portrayal', async () => {
        const doc = createDocument([
            createGeoJSONLayer('coffee', {style: {href: 'https://styles.example.com/coffee.json'}}),
            createGeoJSONLayer('tea')
        ]);

        server.respondWith('https://styles.example.com/coffee.json', [404, {}, 'not found']);

        const built = buildMapDocumentStyle(doc);
        await Promise.resolve();
        server.respond();
        const {style, warnings} = await built;

        expect(warnings[0].layerId).toBe('coffee');
        expect(warnings[0].message).toMatch(/could not be loaded/);
        expect(style.layers.map(layer => layer.id)).toEqual([
            'coffee:default-fill', 'coffee:default-fill-outline', 'coffee:default-line', 'coffee:default-circle', 'tea:points'
        ]);
    });
});
