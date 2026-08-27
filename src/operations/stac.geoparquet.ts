import { execFile } from 'node:child_process';
import type { WriteStream } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';

import pLimit from 'p-limit';
import type { StacCollection, StacItem } from 'stac-ts';

import { main } from '../bin.ts';
import { logger } from '../log.ts';
import { StacSpider } from '../spider.ts';

const execFileAsync = promisify(execFile);

const CatalogKey = 'catalog';

const spider = new StacSpider();
const streams = new Map<string, WriteStream>();

const targetFolder =
  process.argv
    .find((f) => f.startsWith('--target='))
    ?.split('=')
    .at(-1) ?? './output-geoparquet/';

function getOrCreateStream(key: string): WriteStream {
  let stream = streams.get(key);
  if (stream == null) {
    const safeKey = key.replace(/[/\\?%*:|"<>]/g, '_');
    const filePath = `${targetFolder}/${safeKey}.geojson`;
    stream = createWriteStream(filePath);
    streams.set(key, stream);
    logger.info({ key, filePath }, 'stream:created');
  }

  return stream;
}

function writeToStream(key: string, data: string): void {
  const stream = getOrCreateStream(key);
  stream.write(data);
}

export function collectionToStacItem(collection: StacCollection, url: URL): StacItem {
  const collectionId = collection.id ?? 'unknown';

  let bbox: number[] | undefined;
  const rawBbox = collection.extent?.spatial?.bbox?.[0];
  if (Array.isArray(rawBbox) && rawBbox.length >= 4 && rawBbox.every((v): v is number => typeof v === 'number')) {
    bbox =
      rawBbox.length >= 6
        ? [rawBbox[0]!, rawBbox[1]!, rawBbox[3]!, rawBbox[4]!]
        : [rawBbox[0]!, rawBbox[1]!, rawBbox[2]!, rawBbox[3]!];
  }

  let geometry: StacItem['geometry'] = (collection as unknown as StacItem).geometry ?? null;
  if (!geometry && bbox && bbox.length >= 4) {
    const minX = bbox[0]!;
    const minY = bbox[1]!;
    const maxX = bbox[2]!;
    const maxY = bbox[3]!;
    geometry = {
      type: 'Polygon',
      coordinates: [
        [
          [minX, minY],
          [maxX, minY],
          [maxX, maxY],
          [minX, maxY],
          [minX, minY],
        ],
      ],
    };
  }

  const properties: Record<string, unknown> = {
    title: collection.title,
    description: collection.description,
    license: collection.license,
    collection_title: collection.title,
    collection_description: collection.description,
    collection_license: collection.license,
    $source: url.href,
  };

  const interval = collection.extent?.temporal?.interval?.[0];
  if (interval) {
    const start = interval[0];
    const end = interval[1];
    if (start && end && start === end) {
      properties['datetime'] = start;
    } else {
      if (start) properties['start_datetime'] = start;
      if (end) properties['end_datetime'] = end;
    }
  }

  const omitKeys = new Set([
    'id',
    'type',
    'stac_version',
    'links',
    'assets',
    'extent',
    'item',
    'items',
    'stac_extensions',
    '$source',
    'title',
    'description',
    'license',
  ]);

  for (const [key, value] of Object.entries(collection)) {
    if (omitKeys.has(key)) continue;
    properties[key] = value;
  }

  if (properties['datetime'] == null) delete properties['datetime'];

  const item: StacItem = {
    type: 'Feature',
    stac_version: collection.stac_version ?? '1.0.0',
    id: collectionId,
    collection: collectionId,
    geometry,
    bbox,
    properties,
    links: collection.links ?? [],
    assets: collection.assets ?? {},
    stac_extensions: collection.stac_extensions ?? [],
  };

  return item;
}

spider.on('collection', async (collection: StacCollection, url: URL): Promise<boolean> => {
  const hasItemLinks = collection.links?.some((l) => l.rel === 'item');
  if (!hasItemLinks) {
    const item = collectionToStacItem(collection, url);
    const collectionId = collection.id ?? 'unknown';
    const jsonLine = JSON.stringify(item) + '\n';
    writeToStream(collectionId, jsonLine);
    writeToStream(CatalogKey, jsonLine);
  }
  return true;
});

let itemCount = 0;
spider.on('item', async (item: StacItem, url: URL): Promise<void> => {
  // console.log('item', url.href)
  itemCount++;
  if (itemCount % 1000 === 0) logger.info({ url, count: itemCount }, 'progress');
  const collection = await spider.getCollection(item, url);
  const collectionId = collection.id ?? item.collection ?? 'unknown';

  // Ensure item collection field is populated
  if (item.collection == null) item.collection = collectionId;

  // Label item with host
  item.properties['$source'] = url.href;

  // Clean up null datetime for STAC GeoParquet compatibility
  if (item.properties.datetime == null) delete item.properties.datetime;

  // Attach collection-level metadata to item properties (omitting huge subtrees like links/assets/extent)
  const omitKeys = new Set([
    'id',
    'type',
    'stac_version',
    'links',
    'assets',
    'extent',
    'item',
    'items',
    'stac_extensions',
    '$source',
  ]);

  for (const [key, value] of Object.entries(collection)) {
    if (omitKeys.has(key)) continue;
    if (key === 'title') {
      item.properties['collection_title'] = value;
    } else if (key === 'description') {
      item.properties['collection_description'] = value;
    } else if (key === 'license') {
      item.properties['collection_license'] = value;
    } else {
      const propKey = key.startsWith('collection_') ? key : `collection_${key}`;
      item.properties[propKey] = value;
    }
  }

  const jsonLine = JSON.stringify(item) + '\n';

  writeToStream(collectionId, jsonLine);
  writeToStream(CatalogKey, jsonLine);
});

async function convertToParquet(key: string): Promise<void> {
  const safeKey = key.replace(/[/\\?%*:|"<>]/g, '_');
  const geojsonPath = `${targetFolder}/${safeKey}.geojson`;
  const parquetPath = `${targetFolder}/${safeKey}.parquet`;
  try {
    const fileStat = await stat(geojsonPath).catch(() => null);
    if (fileStat == null || fileStat.size === 0) {
      logger.warn({ key, geojsonPath }, 'geoparquet:skip_empty');
      if (fileStat != null) await unlink(geojsonPath).catch(() => {});
      return;
    }
    await execFileAsync('ogr2ogr', ['-f', 'Parquet', parquetPath, geojsonPath]);
    logger.info({ key, parquetPath }, 'geoparquet:converted');
  } catch (err) {
    logger.error({ key, geojsonPath, parquetPath, err: String(err) }, 'geoparquet:convert:failed');
  }
}

spider.on('end', async () => {
  logger.info({ count: streams.size }, 'geoparquet:closing_streams');
  const keys = [...streams.keys()];
  for (const [id, stream] of streams) {
    await new Promise<void>((resolve) => stream.close(() => resolve()));
    logger.info({ id }, 'geoparquet:write:done');
  }

  logger.info({ count: keys.length }, 'geoparquet:converting_to_parquet');
  const limit = pLimit(8);
  await Promise.all(keys.map((key) => limit(() => convertToParquet(key))));
  logger.info({ totalParquetFiles: keys.length }, 'geoparquet:all_converted');
});

await mkdir(targetFolder, { recursive: true });

void main(spider);
