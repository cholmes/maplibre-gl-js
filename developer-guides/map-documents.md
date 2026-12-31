# Map documents

A proposal. This branch adds `applyMapDocument(map, documentOrUrl)`, which renders a
[Cloud-Native Map](https://github.com/cholmes/cng-map-spec) document: an ordered set of layers over
a basemap, with an opening view, navigation limits, groups, legends and provenance. It is written to
be read as a pull request against `main`, and this note is the case for merging it.

## The gap

A style says how to draw sources. It does not say which basemap a map is built on, which overlays a
reader may turn off, what belongs in a layer switcher, what a legend says, where the data came from,
or what the map was forked from. Every application on top of MapLibre answers those questions, and
every one answers them differently: the layer list lives in React state here, in a `metadata` block
there, in a proprietary JSON elsewhere. Two applications cannot open each other's maps, and a map
cannot be published as a file the way a dataset can.

The specification this branch implements is that missing layer, and it is deliberately thin: layers
point at URLs, drawing rules are MapLibre style JSON unmodified, and the whole thing resolves from
one document with no registry, no capabilities fetch and no second specification to implement. It is
what OGC Web Map Context aimed at, rebuilt for PMTiles, COGs and TileJSON.

MapLibre is the obvious first implementation. The specification already writes its styles, so the
cost here is one module and no change to the renderer.

## What is implemented

`src/map_document/` holds three files and nothing is touched outside them except the exports in
`src/index.ts`.

- `map_document.ts` — the document types.
- `build_style.ts` — `mergeMapDocument(doc, resources)`, a pure function from JSON to one
  `StyleSpecification`, and `buildMapDocumentStyle(doc)`, which fetches what the document points at
  and then calls it.
- `apply_map_document.ts` — `applyMapDocument(map, documentOrUrl)`, which calls `setStyle` with the
  result and applies the camera and the navigation limits.

The split matters. The merge is where the specification's rendering algorithm lives — namespaced
layer ids, source substitution, glyph precedence, sprite namespacing, opacity multiplication, zoom
bounds, exclusive groups, the label boundary — and keeping it a pure function of JSON means it is
tested without a map or a network, and that a renderer which resolves documents its own way can
share it. `maplibre-gl-native` could port the same two hundred lines.

The return value is not a map. It is the built style plus one state per document layer:

```ts
type MapDocumentLayerState = {
    id: string;
    title: string;
    styleLayerIds: string[];   // what this document layer expanded to, in render order
    sourceId?: string;
    visible: boolean;
    group?: string;
    attribution?: string;
    popup?: MapDocumentPopup;
    legend?: MapDocumentLegend;
};
```

That is what a layer switcher, a legend and a popup handler each need, and building any of them is
left to the application. `test/debug/map-document.html` builds all three in about a hundred lines,
which is the argument that the shape is the right one: the library does the part that has one
correct answer, and leaves the part that does not.

### Sources

Native: `maplibre-style` (whole, as a basemap or as one overlay), `xyz` raster and `mvt`, `tilejson`,
`geojson`. Through a protocol, if one is registered: `pmtiles`, `cog`. Skipped with a warning:
`geoparquet`, `flatgeobuf`, `wms`, `wmts`, `ogc-tiles`.

A source may also list `alternates`: other deliveries of the same data, each a source object in its
own right. When the canonical source is one this renderer cannot read — an unsupported format, or
`pmtiles`/`cog` with no protocol registered — the alternates are walked and the first readable one is
built instead, with an informational warning naming both. The walk takes a `faster` entry ahead of
the author's order, a `fallback` after it and a `lower-fidelity` or `rendered` one last; a readable
canonical source is always preferred, because the specification says a client takes the first
delivery it renders natively and nothing here can measure a `faster` claim. The chosen delivery's own
`href`, `data_type`, `source_layers` and `format` drive the build, as the specification requires,
while the layer's style applies unchanged — the deliveries are the same data. Only *choice* is
implemented, not *failover*: a chosen delivery that 404s is a source error like any other, which the
specification permits.

Skipping is the specification's rule, not a shortcut — a client that cannot read a format tells the
user and renders the rest. Nothing in `applyMapDocument` throws except a document that is not one.
Warnings come back in the result rather than through `map.fire`, because they are facts about the
document, not errors of the map.

### The `maplibre:` extension

The specification has a STAC-style extension mechanism: a schema URI in the document's `extensions`
array owns a field prefix, unknown fields are ignored, and an extension may only add. The
[`maplibre:` extension](https://github.com/cholmes/cng-map-spec/tree/main/extensions/maplibre)
is the first one, and this branch honours it: `maplibre:light`, `maplibre:sky`, `maplibre:terrain`,
`maplibre:projection` (which is how a document asks for a globe), `maplibre:transition`, and
`maplibre:paint-overrides` on a layer.

This is the part of the proposal that should interest maintainers most. MapLibre's full option
surface is larger than any portable map format should carry, and the alternative to a vendor
extension is MapLibre either shrinking what it can persist or pushing its own features into someone
else's core. The extension is neither: the fields keep their MapLibre names and their MapLibre
shapes, a reader that ignores them gets the same map drawn flat, and anything two implementations
end up adopting is a candidate to graduate into the core with the names intact.

## What it does not do

- **Vector tiles with no style are skipped.** The specification says a client binds style layers by
  testing `source-layer` against the data. A style is built before any tile is fetched, so this
  implementation restricts by the source's `source_layers` where the document gives them and
  otherwise binds everything. A tiled layer with no style at all cannot be portrayed, because the
  document never names the layers inside the archive.
- **COG render parameters are ignored.** A `cog` source carries STAC render-extension parameters —
  `rescale`, `colormap_name`, `bidx`. The `cog://` protocols in the wild take their own options and
  none of them takes these, so a COG renders with the protocol's defaults and the layer gets a
  warning. Honouring them would mean a protocol contract the specification deliberately does not
  define.
- **Map-level `attribution` is returned, not rendered.** `AttributionControl` collects attribution
  from sources. A map's own attribution belongs to no source, so it comes back in the result for the
  application to pass as `customAttribution`. A `Map` option for this would be a small separate PR.
- **Sprite names built from expressions are not rewritten.** The specification says so too; this
  implementation rewrites literal `icon-image`, `fill-pattern` and `line-pattern` values into the
  owning layer's sprite namespace and leaves expressions alone.
- **`projection` other than Web Mercator is a warning.** The document's `projection` is an authority
  code for the CRS of its content. Honouring an arbitrary one would mean going through
  `addProjection`, which this branch does not attempt.

## Open questions for review

1. **Does this belong in the library at all?** It could be a plugin. The argument for the library is
   that the merge rules are style-specification mechanics — the label boundary, the glyph
   precedence, the multi-sprite namespacing — and a plugin would reimplement them against internals
   that move. The argument against is that nothing here needs to be inside the bundle.
2. **`applyMapDocument(map, …)` or `new Map({mapDocument})`?** The current shape replaces the style
   of a live map, which keeps the document out of the constructor's already long option list and
   lets an application swap documents. A constructor option would be friendlier for the common case
   and would avoid the first style load being thrown away.
3. **Should the layer switcher be a control?** `NavigationControl` and `TerrainControl` set a
   precedent for the library shipping UI. A `LayerSwitcherControl` driven by the returned layer
   states would make the feature complete out of the box, at the cost of a widget everyone will want
   to restyle.
4. **Warnings.** Returned in the result today. An `ErrorEvent` with a non-fatal severity, or a
   `map.on('mapdocument.warning')`, would reach code that did not call `applyMapDocument` itself.
5. **Bundle size.** Around a thousand lines of TypeScript, most of it types and doc comments, and
   tree-shakeable for anyone who does not import it — but it is still in the default entry point.

## Trying it

```bash
npm start
open http://localhost:9966/test/debug/map-document.html
```

The debug page carries five documents: a GeoJSON overlay below basemap labels, a PMTiles layer above
them, an exclusive group over a raster basemap with navigation limits, a document using the
`maplibre:` extension for a globe with a sky, and one whose every layer names a format this renderer
cannot read. The last is the interesting one: the map still opens.
