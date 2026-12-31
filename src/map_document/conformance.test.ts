import fs from 'fs';
import path from 'path';
import {afterAll, afterEach, beforeEach, describe, expect, test} from 'vitest';
import {addProtocol, removeProtocol} from '../source/protocol_crud.ts';
import {beforeMapTest, createMap} from '../util/test/util.ts';
import {mergeMapDocument, type MapDocumentResources} from './build_style.ts';
import {applyMapDocument} from './apply_map_document.ts';

import type {LayerSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {MapDocumentLayer, MapDocumentSpecification} from './map_document.ts';

/* eslint-disable vitest/no-conditional-expect -- a fixture-driven runner applies
   whichever checks a case declares, so every assertion sits behind the test for
   its section. The alternative is one test per check kind per case. */

/**
 * Runs the cng-map-spec behavioral conformance suite against the pure
 * map-document functions. The suite lives in the spec repository; point
 * CNG_MAP_SPEC at a checkout, or the suite skips itself.
 *
 * See <spec>/conformance/README.md for the assertion contract. Only the
 * adapter below is specific to this client: everything under "checks" is
 * the contract as written.
 */

const SPEC_REPO = process.env.CNG_MAP_SPEC ?? '/Users/cholmes/repos/cng-map-spec';
const SUITE = path.join(SPEC_REPO, 'conformance');

/** The capability tags this client claims. */
const TAGS = new Set([
    'all',
    'gl-style-clients',
    'whole-style-clients',
    'interleaving-clients',
    'unified-portrayal-clients',
    'nested-stylesheet-clients',
    'camera-bbox-clients',
    'limit-enforcing-clients',
    'legacy-alias-clients',
    'non-wms-clients',
]);

/** Style-layer id tokens this client spells differently. */
const STYLE_LAYER_ALIASES: Record<string, string> = {};

type Expectation = {status?: string; reason_contains?: string[]; applies?: string};
type Check = Record<string, any>;
type Expected = {
    case: string;
    title: string;
    expect: {
        layers?: Record<string, Expectation | Expectation[]>;
        map_status?: Expectation[];
        map_status_absent?: Expectation[];
        view?: Record<string, number[]>;
        limits?: Check;
        style?: Check[];
        sources?: Check[];
    };
};

const readJSON = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const applies = (check: {applies?: string}) =>
    (check.applies ?? 'all').split(',').every(tag => TAGS.has(tag.trim()));

// --- adapter: feed one case document to this client -------------------------

/**
 * Stands in for the network. Every referenced document in the suite is a
 * fixture-local relative href, so the resources are read off disk and keyed
 * the way mergeMapDocument wants them: by document layer id.
 */
function readResources(doc: MapDocumentSpecification, dir: string): MapDocumentResources {
    const asset = (href: string | undefined) =>
        href && !/^[a-z]+:/i.test(href) ? readJSON(path.join(dir, href)) : undefined;
    const resources: MapDocumentResources = {};
    const basemap = doc.basemap?.source;
    if (basemap?.type === 'maplibre-style') {
        const style = asset(basemap.href);
        if (style) resources.basemapStyle = style;
    }
    for (const layer of doc.layers ?? []) {
        const style = asset(layer.style?.href);
        if (style) (resources.layerStyles ??= {})[layer.id] = style;
        if (layer.source?.type === 'maplibre-style') {
            const embedded = asset(layer.source.href);
            if (embedded) (resources.layerSourceStyles ??= {})[layer.id] = embedded;
        }
    }
    return resources;
}

/** The style layers one document layer expanded to, in order. */
function styleLayersOf(built: ReturnType<typeof mergeMapDocument>, layerId: string): LayerSpecification[] {
    const state = built.layers.find(l => l.id === layerId);
    const byId = new Map(built.style.layers.map(l => [l.id, l]));
    return (state?.styleLayerIds ?? [])
        .map(id => byId.get(id))
        .filter((layer): layer is LayerSpecification => Boolean(layer));
}

/** The URL this client would request for the delivery it chose. */
function sourceUrlOf(built: ReturnType<typeof mergeMapDocument>, layerId: string): string {
    const source = built.style.sources?.[layerId] as any;
    if (!source) return '';
    const url = source.tiles?.[0] ?? source.url ?? source.data;
    return typeof url === 'string' ? url : JSON.stringify(url ?? '');
}

// --- checks: the contract ---------------------------------------------------

const matches = (actual: {status: string; reason?: string}, want: Expectation) => {
    if (want.status && actual.status !== want.status) return false;
    const reason = (actual.reason ?? '').toLowerCase();
    return (want.reason_contains ?? []).every(part => reason.includes(part.toLowerCase()));
};

/**
 * A token matches a style layer whose id is the token, or ends with a
 * separator followed by it. Suffix matching only, so `default-fill` does
 * not match `default-fill-outline`.
 */
function resolveStyleLayer(layers: LayerSpecification[], token: string): LayerSpecification[] {
    const want = STYLE_LAYER_ALIASES[token] ?? token;
    return layers.filter(l =>
        l.id === want || [':', '/', '-', '_'].some(sep => l.id.endsWith(sep + want)));
}

function pointer(value: any, ptr: string): any {
    let node = value;
    for (const raw of ptr.split('/').slice(1)) {
        const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
        if (node === null || typeof node !== 'object' || !(key in node)) return undefined;
        node = node[key];
    }
    return node;
}

function runStyleCheck(check: Check, layers: LayerSpecification[], all: LayerSpecification[]) {
    const found = check.style_layer ? resolveStyleLayer(layers, check.style_layer) : [];
    switch (check.check) {
        case 'style_layer_present':
            expect(found.map(l => l.id), `${check.style_layer} present`).toHaveLength(1);
            break;
        case 'style_layer_absent':
            expect(found.map(l => l.id), `${check.style_layer} absent`).toHaveLength(0);
            break;
        case 'style_layer_count':
            expect(layers.map(l => l.id), 'expanded style layers').toHaveLength(check.count);
            break;
        case 'style_layer_value': {
            expect(found.map(l => l.id), `${check.style_layer} resolves once`).toHaveLength(1);
            expect(pointer(found[0], check.pointer), `${check.style_layer}${check.pointer}`)
                .toEqual(check.equals);
            break;
        }
        case 'style_layer_pointer_absent':
            expect(found.map(l => l.id), `${check.style_layer} resolves once`).toHaveLength(1);
            expect(pointer(found[0], check.pointer), `${check.style_layer}${check.pointer}`)
                .toBeUndefined();
            break;
        case 'style_layer_immediately_before': {
            expect(layers.length, 'the layer drew something').toBeGreaterThan(0);
            const target = resolveStyleLayer(all, check.before);
            expect(target.map(l => l.id), `${check.before} resolves once`).toHaveLength(1);
            const ids = all.map(l => l.id);
            const boundary = ids.indexOf(target[0].id);
            const last = ids.indexOf(layers[layers.length - 1].id);
            expect(last, `last overlay layer sits directly before ${check.before}`)
                .toBe(boundary - 1);
            break;
        }
        default:
            throw new Error(`unknown style check: ${check.check}`);
    }
}

// --- the suite --------------------------------------------------------------

const suiteExists = fs.existsSync(path.join(SUITE, 'index.json'));
const describeSuite = suiteExists ? describe : describe.skip;

describeSuite('cng-map conformance suite', () => {
    const index = suiteExists ? readJSON(path.join(SUITE, 'index.json')) : {cases: []};
    const skipped: string[] = [];

    beforeEach(() => {
        beforeMapTest();
        // A registered protocol is what tells this client it can read a
        // pmtiles delivery; without one every pmtiles case skips for the
        // wrong reason.
        addProtocol('pmtiles', async () => ({data: new ArrayBuffer(0)}));
    });
    afterEach(() => removeProtocol('pmtiles'));
    afterAll(() => {
        if (skipped.length) console.info(`conformance: checks skipped by tag: ${skipped.join(', ')}`);
    });

    for (const entry of index.cases as Array<{case: string}>) {
        const dir = path.join(SUITE, 'cases', entry.case);
        const expected: Expected = readJSON(path.join(dir, 'expected.json'));

        test(`${entry.case}: ${expected.title}`, async () => {
            const doc: MapDocumentSpecification = readJSON(path.join(dir, 'document.map.json'));
            const baseUrl = `file://${path.join(dir, 'document.map.json')}`;
            const built = mergeMapDocument(doc, readResources(doc, dir), {baseUrl});
            const want = expected.expect;

            // layer statuses
            for (const [layerId, raw] of Object.entries(want.layers ?? {})) {
                const state = built.layers.find(l => l.id === layerId);
                expect(state, `layer ${layerId} is reported`).toBeDefined();
                const options = (Array.isArray(raw) ? raw : [raw]).filter(applies);
                if (!options.length) {
                    skipped.push(`${entry.case}/layers/${layerId}`);
                    continue;
                }
                expect(
                    options.some(option => matches(state, option)),
                    `layer ${layerId}: got ${state.status} "${state.reason ?? ''}", wanted ${JSON.stringify(options)}`,
                ).toBe(true);
            }

            // map-level statuses
            for (const option of want.map_status ?? []) {
                if (!applies(option)) {
                    skipped.push(`${entry.case}/map_status`);
                    continue;
                }
                expect(
                    built.statuses.some(s => matches(s, option)),
                    `map status ${JSON.stringify(option)} among ${JSON.stringify(built.statuses)}`,
                ).toBe(true);
            }
            for (const option of want.map_status_absent ?? []) {
                if (!applies(option)) continue;
                expect(
                    built.statuses.filter(s => matches(s, option)),
                    `no map status matching ${JSON.stringify(option)}`,
                ).toEqual([]);
            }

            // style facts
            for (const check of want.style ?? []) {
                if (!applies(check)) {
                    skipped.push(`${entry.case}/style/${check.check}`);
                    continue;
                }
                runStyleCheck(check, styleLayersOf(built, check.layer), built.style.layers);
            }

            // resolved delivery URLs
            for (const check of want.sources ?? []) {
                if (!applies(check)) {
                    skipped.push(`${entry.case}/sources/${check.check}`);
                    continue;
                }
                const url = sourceUrlOf(built, check.layer);
                if (check.check === 'source_url_contains') {
                    expect(url, `${check.layer} source url`).toContain(check.value);
                } else if (check.check === 'source_url_not_contains') {
                    expect(url, `${check.layer} source url`).not.toContain(check.value);
                } else {
                    throw new Error(`unknown source check: ${check.check}`);
                }
            }

            // camera and navigation limits, which need a real map
            if (want.view || (want.limits && applies(want.limits))) {
                const map = createMap();
                await applyMapDocument(map, doc, {baseUrl});
                const view = want.view;
                if (view?.center_near) {
                    const [lon, lat, tol] = view.center_near;
                    expect(map.getCenter().lng, 'centre longitude').toBeCloseTo(lon, -Math.log10(tol));
                    expect(map.getCenter().lat, 'centre latitude').toBeCloseTo(lat, -Math.log10(tol));
                }
                if (view?.zoom_near) {
                    const [zoom, tol] = view.zoom_near;
                    expect(Math.abs(map.getZoom() - zoom), `zoom ${map.getZoom()} near ${zoom}`)
                        .toBeLessThanOrEqual(tol);
                }
                if (view?.bearing_near) {
                    expect(Math.abs(map.getBearing() - view.bearing_near[0]), 'bearing')
                        .toBeLessThanOrEqual(view.bearing_near[1]);
                }
                if (view?.pitch_near) {
                    expect(Math.abs(map.getPitch() - view.pitch_near[0]), 'pitch')
                        .toBeLessThanOrEqual(view.pitch_near[1]);
                }
                if (view?.bbox_within) {
                    const [w, s, e, n] = view.bbox_within;
                    const bounds = map.getBounds();
                    expect(bounds.getWest(), 'west').toBeGreaterThanOrEqual(w);
                    expect(bounds.getSouth(), 'south').toBeGreaterThanOrEqual(s);
                    expect(bounds.getEast(), 'east').toBeLessThanOrEqual(e);
                    expect(bounds.getNorth(), 'north').toBeLessThanOrEqual(n);
                }
                if (want.limits && applies(want.limits)) {
                    if (want.limits.min_zoom !== undefined) {
                        expect(map.getMinZoom(), 'min zoom, inclusive').toBe(want.limits.min_zoom);
                    }
                    if (want.limits.max_zoom !== undefined) {
                        expect(map.getMaxZoom(), 'max zoom, inclusive').toBe(want.limits.max_zoom);
                    }
                } else if (want.limits) {
                    skipped.push(`${entry.case}/limits`);
                }
                map.remove();
            }
        });
    }
});

// Keeps the type import honest when a future case needs it.
export type {MapDocumentLayer};
