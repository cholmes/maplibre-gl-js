import {beforeEach, describe, expect, test} from 'vitest';
import {beforeMapTest, createMap} from '../util/test/util.ts';
import {applyMapDocument, defaultBounds} from './apply_map_document.ts';

import type {Map as MapLibreMap} from '../ui/map.ts';
import type {MapDocumentSpecification} from './map_document.ts';

function createDocument(overrides: Partial<MapDocumentSpecification> = {}): MapDocumentSpecification {
    return {
        map_version: '0.1.0',
        type: 'Map',
        title: 'Test map',
        layers: [{id: 'coffee', source: {type: 'geojson', data: {type: 'FeatureCollection', features: []}}}],
        ...overrides
    };
}

describe('applyMapDocument', () => {
    let map: MapLibreMap;

    beforeEach(() => {
        beforeMapTest();
        map = createMap();
    });

    test('moves the map to the document opening view', async () => {
        await applyMapDocument(map, createDocument({view: {center: [-73.985, 40.727], zoom: 14, bearing: 30, pitch: 45}}));

        expect(map.getCenter().lng).toBeCloseTo(-73.985);
        expect(map.getCenter().lat).toBeCloseTo(40.727);
        expect(map.getZoom()).toBeCloseTo(14);
        expect(map.getBearing()).toBeCloseTo(30);
        expect(map.getPitch()).toBeCloseTo(45);
    });

    test('frames the view bbox, which wins over center and zoom', async () => {
        await applyMapDocument(map, createDocument({view: {center: [0, 0], zoom: 1, bbox: [-125, 24, -66, 50]}}));

        expect(map.getCenter().lng).toBeCloseTo(-95.5);
        expect(map.getCenter().lat).toBeGreaterThan(30);
        expect(map.getZoom()).toBeGreaterThan(1);
    });

    test('applies the extent as navigation limits, both zoom bounds inclusive', async () => {
        await applyMapDocument(map, createDocument({extent: {bbox: [9, 47.7, 10.5, 48.7], zoom_range: [7, 16]}}));

        expect(map.getMinZoom()).toBe(7);
        expect(map.getMaxZoom()).toBe(16);
        expect(map.getMaxBounds().getWest()).toBeCloseTo(9);
        expect(map.getMaxBounds().getNorth()).toBeCloseTo(48.7);
    });

    test('reads the 0.1.0 minzoom and maxzoom as a legacy alias of zoom_range', async () => {
        await applyMapDocument(map, createDocument({extent: {minzoom: 5, maxzoom: 12}}));

        expect(map.getMinZoom()).toBe(5);
        expect(map.getMaxZoom()).toBe(12);
    });

    test('takes zoom_range over the spelling it replaces when a document carries both', async () => {
        await applyMapDocument(map, createDocument({extent: {zoom_range: [7, 16], minzoom: 5, maxzoom: 12}}));

        expect(map.getMinZoom()).toBe(7);
        expect(map.getMaxZoom()).toBe(16);
    });

    test('turns off the gestures the document turns off and leaves the rest alone', async () => {
        map = createMap({interactive: true});

        await applyMapDocument(map, createDocument({interaction: {scroll_zoom: false, drag_rotate: false, keyboard: false}}));

        expect(map.scrollZoom.isEnabled()).toBe(false);
        expect(map.dragRotate.isEnabled()).toBe(false);
        expect(map.keyboard.isEnabled()).toBe(false);
        expect(map.dragPan.isEnabled()).toBe(true);
        expect(map.touchZoomRotate.isEnabled()).toBe(true);
    });

    test('leaves every gesture on for a document that says nothing about them', async () => {
        map = createMap({interactive: true});

        await applyMapDocument(map, createDocument({interaction: {}}));

        expect(map.scrollZoom.isEnabled()).toBe(true);
        expect(map.dragPan.isEnabled()).toBe(true);
        expect(map.keyboard.isEnabled()).toBe(true);
    });

    test('reports that one touch handler cannot drop the pinch and keep the twist', async () => {
        map = createMap({interactive: true});

        const {statuses} = await applyMapDocument(map, createDocument({interaction: {touch_zoom: false}}));

        expect(map.touchZoomRotate.isEnabled()).toBe(false);
        expect(statuses).toEqual([{status: 'approximated', reason: expect.stringContaining('`touch_rotate` is off as well')}]);
    });

    test('leaves the gestures alone when asked to', async () => {
        map = createMap({interactive: true});

        await applyMapDocument(map, createDocument({interaction: {scroll_zoom: false}}), {applyInteraction: false});

        expect(map.scrollZoom.isEnabled()).toBe(true);
    });

    test('leaves the camera alone when asked to', async () => {
        map.jumpTo({center: [0, 0], zoom: 3});

        await applyMapDocument(map, createDocument({view: {center: [-73.985, 40.727], zoom: 14}}), {applyView: false});

        expect(map.getZoom()).toBeCloseTo(3);
    });

    test('puts the document layers on the map', async () => {
        const {layers} = await applyMapDocument(map, createDocument());
        await map.once('style.load');

        expect(layers).toHaveLength(1);
        expect(map.getLayer('coffee:default-circle')).toBeTruthy();
        expect(map.getSource('coffee')).toBeTruthy();
    });

    test('reports a projection it cannot draw instead of refusing the document', async () => {
        const {warnings, statuses} = await applyMapDocument(map, createDocument({projection: 'EPSG:4326'}));

        expect(warnings[0].message).toMatch(/draws the document in Web Mercator/);
        expect(statuses).toEqual([{status: 'approximated', reason: expect.stringContaining('draws the document in Web Mercator')}]);
    });

    test('says nothing about Esri\'s and OSGeo\'s spellings of Web Mercator, which it draws as authored', async () => {
        for (const projection of ['102100', 'EPSG:102100', 'EPSG:900913', 'EPSG:3857']) {
            const {warnings, statuses} = await applyMapDocument(map, createDocument({projection}));

            expect(warnings).toEqual([]);
            expect(statuses).toEqual([]);
        }
    });

    test('reports a layer it skipped in the layer states as well as in the warnings', async () => {
        const doc = createDocument({layers: [{id: 'rivers', source: {type: 'local', name: 'rivers.shp'}}]});

        const {layers, warnings} = await applyMapDocument(map, doc);

        expect(layers).toMatchObject([{id: 'rivers', status: 'skipped'}]);
        expect(warnings[0].message).toMatch(/rivers.shp/);
    });

    test('rejects a document that is not one', async () => {
        await expect(applyMapDocument(map, {title: 'Not a map'} as never)).rejects.toThrow('Not a map document');
    });
});

describe('defaultBounds', () => {
    test('frames the extent of a document with no view', () => {
        expect(defaultBounds(createDocument({extent: {bbox: [9, 47.7, 10.5, 48.7]}}))).toEqual([9, 47.7, 10.5, 48.7]);
    });

    test('frames the union of the layer extents when the document states none of its own', () => {
        const doc = createDocument({
            layers: [
                {id: 'a', bbox: [0, 0, 1, 1], source: {type: 'geojson', href: 'https://data.example.com/a.geojson'}},
                {id: 'b', bbox: [2, -1, 3, 0.5], source: {type: 'geojson', href: 'https://data.example.com/b.geojson'}}
            ]
        });

        expect(defaultBounds(doc)).toEqual([0, -1, 3, 1]);
    });

    test('drops the elevations of a six-number bbox', () => {
        expect(defaultBounds(createDocument({extent: {bbox: [9, 47.7, 100, 10.5, 48.7, 2000]}}))).toEqual([9, 47.7, 10.5, 48.7]);
    });

    test('frames the world for a document that says nothing about where it is', () => {
        expect(defaultBounds(createDocument({layers: []}))).toEqual([-180, -85.051129, 180, 85.051129]);
    });
});
